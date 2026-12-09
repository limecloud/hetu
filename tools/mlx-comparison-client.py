#!/usr/bin/env python3
"""用本地 MLX LM 和对照记录器执行单轮模型验收。"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from time import monotonic
from uuid import uuid4

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"

MAX_GENERATION_TOKENS = 2048


def emit(value):
    print(json.dumps(value, ensure_ascii=False), flush=True)


class OutputError(ValueError):
    def __init__(self, category, message):
        super().__init__(message)
        self.category = category


def native_tool_catalog(schema):
    properties = schema["inputSchema"]["properties"]
    actions = properties["action"].get("enum", [])
    if "comparison.read_state" not in actions:
        return [{"type": "function", "function": {"name": schema["name"],
                 "description": schema["description"], "parameters": schema["inputSchema"]}}]

    # 这些签名只缩短已公布的请求。记录器仍持有工程绑定和试算结果。
    def tool(name, action, description, parameters=None, required=()):
        return {"type": "function", "action": action, "function": {"name": name, "description": description,
                "parameters": {"type": "object", "properties": parameters or {},
                               "required": list(required), "additionalProperties": False}}}

    tools = [tool("read_video_state", "comparison.read_state", "读取当前固定剪辑工程、原片段和时基。"),
             tool("read_edit_schema", "comparison.read_put_edit", "读取 put_edit 的当前 Schema。")]
    if "comparison.calculate" in actions and "source" in properties:
        tools.append(tool("calculate_video_edit", "comparison.calculate",
            "根据已读取的工程写一段简短的 Rhai 源码，从 state.plugin_objects 计算完整的 put_edit arguments。"
            "沿用原素材及已有字段，只修改用户要求的值。直接在 source 传源码字符串。",
            {"source": properties["source"], "parameters": {"type": "object"}}, ("source",)))
        tools.append(tool("prepare_video_candidate", "comparison.prepare_candidate",
                          "校验并提交本次成功试算的完整结果为候选。"))
    else:
        tools.append(tool("prepare_video_candidate", "comparison.prepare_candidate",
            "用当前 put_edit Schema 准备新候选。edit 是完整剪辑对象，包含新剪辑 id、time_base 和 clips。"
            "片段从原工程保留素材归属和原时基。", {"edit": {"type": "object"}}, ("edit",)))
    return [tool for tool in tools if tool["action"] in actions]


def native_request(tool, arguments):
    parameters = tool["function"]["parameters"]
    fields = parameters["properties"]
    if (not isinstance(arguments, dict) or not set(parameters["required"]) <= arguments.keys() <= fields.keys()
            or any(not isinstance(value, str if fields[key]["type"] == "string" else dict)
                   for key, value in arguments.items())):
        raise OutputError("invalid_request_shape", "工具参数与当前签名不符，请按声明提供必填字段和类型")
    inputs = {key: value for key, value in arguments.items() if key != "source"}
    return {"action": tool["action"], "input": inputs,
            **({"source": arguments["source"]} if "source" in arguments else {})}


def parse_answer(text, tokenizer, tools, supports_source=False):
    tool_start = tokenizer.tool_call_start if tools else None
    json_prefixes = ("{", "```json")
    answer_prefixes = (*json_prefixes, tool_start) if tool_start else json_prefixes
    text = text.strip()
    if tokenizer.think_end and not text.startswith(answer_prefixes):
        # 思考结束标记也可能是原文或脚本的一部分。
        text = text.split(tokenizer.think_end, 1)[-1].strip()
    if tool_start and tool_start in text and not text.startswith(json_prefixes):
        call = text.split(tool_start, 1)[1]
        body, end, remaining = call.partition(tokenizer.tool_call_end)
        if not end:
            raise OutputError("unclosed_tool_call", "工具调用缺少结束标记")
        if tool_start in remaining:
            raise OutputError("multiple_tool_calls", "一次只能发出一个工具调用")
        try:
            request = tokenizer.tool_parser(body.strip(), tools)
        except json.JSONDecodeError as error:
            raise OutputError("invalid_tool_json", f"工具参数 JSON 第 {error.lineno} 行第 {error.colno} 列无法解析，请检查该处括号和分隔符") from None
        except (ValueError, KeyError, TypeError):
            raise OutputError("invalid_tool_call", "工具调用无法解析，请按照当前工具模板核对函数和参数") from None
        selected = next((tool for tool in tools if isinstance(request, dict)
                         and request.get("name") == tool["function"]["name"]), None)
        if selected is None:
            raise OutputError("unexpected_tool", "工具名与目录不符")
        arguments = request.get("arguments")
        if "action" in selected:
            return native_request(selected, arguments)
        return validate_answer(arguments, supports_source)
    if text.startswith("```json\n") and text.endswith("```"):
        text = text[8:-3]
    try:
        answer = json.loads(text)
    except json.JSONDecodeError as error:
        raise OutputError("invalid_response_json", f"响应 JSON 第 {error.lineno} 行第 {error.colno} 列无法解析，请检查该处括号和分隔符") from None
    return validate_answer(answer, supports_source)


def validate_answer(answer, supports_source):
    if isinstance(answer, dict):
        if set(answer) == {"done"} and isinstance(answer["done"], str):
            return answer
        if (set(answer) <= {"action", "input", "view", "source"} and isinstance(answer.get("action"), str)
                and isinstance(answer.get("input"), dict) and isinstance(answer.get("view", {}), dict)
                and ("source" not in answer or (supports_source and answer["action"] == "comparison.calculate"
                                               and isinstance(answer["source"], str)))):
            # 未公布的动作同样交给记录器，保留模型选路失败的证据。
            return answer
    description = "工具参数须包含字符串 action 和对象 input，可选对象 view"
    if supports_source:
        description += "。comparison.calculate 可在工具顶层提供字符串 source"
    raise OutputError("invalid_request_shape", description)


def recover_read_request(response, tokenizer, tools, expected):
    if not isinstance(expected, dict) or expected.get("action") != "hetu.work_changes.state":
        return None
    body = response.strip()
    native = bool(tools and body.startswith(tokenizer.tool_call_start))
    if native:
        if not body.endswith(tokenizer.tool_call_end):
            return None
        body = body.removeprefix(tokenizer.tool_call_start).removesuffix(tokenizer.tool_call_end).strip()
    if not body.startswith("{") or not body.endswith("}"):
        return None
    try:
        repaired = json.loads(body + "}")
    except json.JSONDecodeError:
        return None
    if native and repaired == {"name": tools[0]["function"]["name"], "arguments": expected}:
        return repaired["arguments"]
    if not native and repaired == expected:
        return repaired
    return None


def chat_messages(system, task, schema, history, native_tools, retry):
    if not native_tools:
        system += "\n用 JSON 对象直接提供工具参数。工具合同如下。\n" + json.dumps(schema, ensure_ascii=False)
    messages = [{"role": "system", "content": system},
                {"role": "user", "content": json.dumps(task, ensure_ascii=False)}]
    for answer, result in history:
        selected = next((tool for tool in native_tools if tool.get("action") == answer["action"]), None)
        if selected is not None and "view" not in answer:
            arguments = dict(answer["input"])
            if "source" in answer:
                arguments["source"] = answer["source"]
            try:
                native_request(selected, arguments)
            except OutputError:
                selected = None
        elif native_tools and "action" not in native_tools[0]:
            selected, arguments = native_tools[0], answer
        else:
            selected = None
        if selected is not None:
            messages.extend([
                {"role": "assistant", "content": "", "tool_calls": [
                    {"type": "function", "function": {"name": selected["function"]["name"], "arguments": arguments}}]},
                {"role": "tool", "content": result},
            ])
        else:
            messages.extend([{"role": "assistant", "content": json.dumps(answer, ensure_ascii=False)},
                             {"role": "user", "content": "工具回包：\n" + result}])
    if retry:
        messages[-1]["content"] += "\n\n" + retry
    return messages


def rejected_output_excerpt(response):
    response = response.strip()
    if len(response) > 1600:
        response = response[:800] + "\n…\n" + response[-800:]
    # 原输出可能含模板控制标记。作为引用交回，避免分词器把它当成新消息或工具调用。
    return json.dumps(response, ensure_ascii=False).replace("<", "\\u003c").replace(">", "\\u003e")


def run(args):
    import mlx_lm
    from mlx_lm.sample_utils import make_sampler

    task = json.load(sys.stdin)
    mcp_args = json.loads(args.recorder)
    model, tokenizer = mlx_lm.load(str(args.directory))
    session_id = uuid4().hex
    called = 0
    input_tokens = output_tokens = invalid = recovered = turns = 0
    end_reason = "tool_budget"
    started = monotonic()
    with subprocess.Popen(mcp_args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          text=True, encoding="utf-8") as recorder:
        next_id = 0

        def rpc(method, params):
            nonlocal next_id
            next_id += 1
            request = {"jsonrpc": "2.0", "id": next_id, "method": method, "params": params}
            recorder.stdin.write(json.dumps(request, ensure_ascii=False) + "\n")
            recorder.stdin.flush()
            reply = json.loads(recorder.stdout.readline())
            if reply.get("id") != next_id or "result" not in reply:
                raise ValueError("记录器回包不符")
            return reply["result"]

        rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                           "clientInfo": {"name": "hetu-mlx-comparison", "version": "1"}})
        catalog = rpc("tools/list", {})["tools"]
        if len(catalog) != 1 or catalog[0]["name"] != "hetu_call_action":
            raise ValueError("对照记录器工具目录不符")
        server = "hetu_comparison"
        tool = "mcp__hetu_comparison__hetu_call_action"
        emit({"type": "system", "subtype": "init", "session_id": session_id, "tools": [tool],
              "mcp_servers": [{"name": server, "status": "connected", "source": "local-stdio"}]})
        schema = catalog[0]
        native_tools = []
        if tokenizer.has_tool_calling and tokenizer.tool_call_start and tokenizer.tool_call_end and tokenizer.tool_parser:
            native_tools = native_tool_catalog(schema)
        supported_tools = native_tools
        properties = schema["inputSchema"]["properties"]
        actions = properties["action"].get("enum", [])
        supports_source = "source" in properties
        if "comparison.read_state" in actions:
            first_read = '首次调用使用 {"action":"comparison.read_state","input":{}}。'
        else:
            first_read = "将任务中的 read_request 作为首次工具参数。"
        base_system = args.system_prompt + (
            '\n每次只发出一个工具调用，完成或无法继续时输出 {"done":"说明"}。'
        )
        history = []
        retry = None
        retried_native_shape = False
        for _ in range(task["call_limit"] + 3):
            named_tools = native_tools and "action" in native_tools[0]
            system = base_system + first_read + "首次请求省略 view。"
            if named_tools:
                system = ('按固定任务准备候选。先调用 read_video_state，再调用 read_edit_schema。'
                          '按本组提供的工具处理并验证结果，每次调用一个工具。'
                          '完成或无法继续时输出 {"done":"说明"}。')
            messages = chat_messages(system, task, schema, history, native_tools, retry)
            signatures = [{"type": tool["type"], "function": tool["function"]} for tool in native_tools]
            prompt = tokenizer.apply_chat_template(messages, tools=signatures or None, tokenize=True,
                                                   add_generation_prompt=True, enable_thinking=False)
            if len(prompt) > 28_000:
                end_reason = "context_budget"
                break
            response_parts = []
            final_chunk = None
            for chunk in mlx_lm.stream_generate(model, tokenizer, prompt=prompt, max_tokens=MAX_GENERATION_TOKENS,
                                                sampler=make_sampler(temp=0.0)):
                response_parts.append(chunk.text)
                final_chunk = chunk
            if final_chunk is None:
                raise ValueError("本地模型没有返回生成结果。")
            turns += 1
            response = "".join(response_parts)
            input_tokens += final_chunk.prompt_tokens
            output_tokens += final_chunk.generation_tokens
            try:
                answer = parse_answer(response, tokenizer, supported_tools, supports_source)
            except OutputError as error:
                recovery_tools = [] if named_tools else native_tools
                answer = None if called else recover_read_request(response, tokenizer, recovery_tools, task.get("read_request"))
                if answer is None:
                    invalid += 1
                    emit({"type": "output_diagnostic", "turn": turns, "category": error.category,
                          "length_limited": getattr(final_chunk, "finish_reason", None) == "length"
                          or final_chunk.generation_tokens >= MAX_GENERATION_TOKENS})
                    if invalid == 3:
                        end_reason = "invalid_output"
                        break
                    retry = (f"上一条输出无法执行。{error}。\n"
                             f"失败输出摘录（JSON 字符串）\n{rejected_output_excerpt(response)}\n")
                    if native_tools and error.category == "invalid_request_shape" and not retried_native_shape:
                        retried_native_shape = True
                        retry += "继续使用当前原生工具格式，每次只调用一次，参数按当前签名填写。"
                    else:
                        native_tools = []
                        retry += "下一条直接输出一个普通 JSON 对象，顶层写 action 和 input，按需写 view。"
                        if not called:
                            retry += first_read
                    retry += '结束时输出 {"done":"说明"}。'
                    continue
                recovered += 1
            if "done" in answer:
                end_reason = "done"
                break
            if called == task["call_limit"]:
                break
            called += 1
            emit({"type": "assistant", "message": {"model": args.model,
                  "content": [{"type": "tool_use", "id": str(called), "name": tool}]}})
            reply = rpc("tools/call", {"name": catalog[0]["name"], "arguments": answer})
            result = reply.get("structuredContent", reply.get("content"))
            history.append((answer, json.dumps(result, ensure_ascii=False)))
            retry = None
        recorder.stdin.close()
        if recorder.wait(timeout=30) != 0:
            raise ValueError("对照记录器异常退出")
    if not called:
        emit({"type": "assistant", "message": {"model": args.model, "content": []}})
    emit({"type": "result", "subtype": "success", "is_error": False, "session_id": session_id,
          "num_turns": turns, "duration_api_ms": round((monotonic() - started) * 1000), "total_cost_usd": 0,
          "usage": {"input_tokens": input_tokens, "output_tokens": output_tokens},
          "generation_end": end_reason, "invalid_model_outputs": invalid, "recovered_read_requests": recovered})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--system-prompt", required=True)
    parser.add_argument("--recorder", required=True)
    run(parser.parse_args())
