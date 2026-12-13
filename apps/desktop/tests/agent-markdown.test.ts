import test from "node:test";
import assert from "node:assert/strict";
import {unified} from "unified";
import remarkParse from "remark-parse";
import {remarkChatMath} from "../src/renderer/chat-math.ts";
import {agentMarkdownPlugins,remarkAgentLineBreaks} from "../src/renderer/agent-markdown.ts";

test("聊天公式区分金额、数值起始的 TeX、引用、代码与跨行公式",()=>{
 const processor=unified().use(remarkParse).use(agentMarkdownPlugins!).use(remarkChatMath);
 const formulas=(source:string)=>{
  const tree=processor.runSync(processor.parse(source)) as any;
  return tree.children.flatMap((p:any)=>p.children??[]).filter((n:any)=>n.data?.hName==="span").map((n:any)=>n.value);
 };
 assert.deepEqual(formulas(String.raw`$5 for x_1 and ($y$) $4.3 \times 10^{-8}$`),["$y$",String.raw`$4.3 \times 10^{-8}$`]);
 assert.deepEqual(formulas("$5 and $10\n$HOME and $PATH\n`$x$` \\[1, 2\\] $未结束"),[]);
 assert.deepEqual(formulas("$$\nx\n$$"),["$$\nx\n$$"]);
 assert.deepEqual(formulas("\\(".repeat(5000)+"x\\)"),["\\(x\\)"]);
 assert.deepEqual(formulas(String.raw`$5 \text{a {b {c}} mol}$ $5 mol x^2$`),[String.raw`$5 \text{a {b {c}} mol}$`]);
 assert.deepEqual(formulas("$$\nx^2\n$$\n\\(a_b\\) \\[x+y\\]"),["$$\nx^2\n$$","\\(a_b\\)","\\[x+y\\]"]);
 assert.deepEqual(formulas("```tex\n$a$\n```\n\\$a$"),[]);
});

test("Agent文稿保留单换行、范围文字及代码，只将双波浪显示为删除线",()=>{
 const source="第1~2章，参考3~4项\r\n下一行\n*强调\n继续*\n\n~~撤回~~\n\n`1~2\n代码`\n\n```text\n原代码\n保持\n```";
 const processor=unified().use(remarkParse).use(agentMarkdownPlugins!);const tree=processor.runSync(processor.parse(source)) as any;
 const paragraph=tree.children[0];assert.equal(paragraph.children[0].value,"第1~2章，参考3~4项");assert.equal(paragraph.children.filter((node:any)=>node.type==="break").length,2);assert.equal(paragraph.children.find((node:any)=>node.type==="emphasis").children[1].type,"break");
 assert.equal(tree.children[1].children[0].type,"delete");assert.equal(tree.children[2].children[0].type,"inlineCode");assert.equal(tree.children.at(-1).value,"原代码\n保持");assert.equal(source.includes("\r\n"),true);
});

test("长段落的六万五千个换行及深层节点不会展开调用参数或截断原文字",()=>{
 const source="a\n".repeat(65000),processor=unified().use(remarkParse).use(agentMarkdownPlugins!);const tree=processor.runSync(processor.parse(source)) as any;const nodes=tree.children[0].children;
 assert.equal(nodes.filter((node:any)=>node.type==="break").length,64999);assert.equal(nodes.length,129999);assert.equal(nodes.filter((node:any)=>node.type==="text").map((node:any)=>node.value).join(""),"a".repeat(65000));
 const leaf={type:"text",value:"\na\r\r\nb\n"};let nested:any=leaf;for(let n=0;n<16000;n++)nested={type:"emphasis",children:[nested]};const root={type:"root",children:[nested]};remarkAgentLineBreaks()(root);let cursor:any=root;for(let n=0;n<16000;n++)cursor=cursor.children[0];assert.deepEqual(cursor.children.map((node:any)=>node.type),["break","text","break","break","text","break"]);
});
