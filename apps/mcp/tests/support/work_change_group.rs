use super::{Client, Kernel, Value, json};
use std::{path::Path, time::Duration};

fn author(kernel: &Kernel, action: &str, input: Value) -> Value {
    let response = kernel.request(json!({
        "action":format!("hetu.{action}"),"contract_revision":"1","input":input
    }));
    assert_eq!(response["status"], "succeeded", "{response}");
    response["data"].clone()
}

fn open(root: &Path, title: &str, kind: &str) -> Kernel {
    Kernel::open(json!({"workspace_path":root.join(title),"mode":"author","create":{
        "title":title,"locale":"zh-CN","work_type":kind,"operation_key":"init"
    }})).unwrap()
}

async fn invoke(client: &mut Client, action: &str, input: Value) -> Value {
    client.tool("hetu_call_action", json!({"action":format!("hetu.{action}"),"input":input})).await
}

fn grant(kernel: &Kernel, directory: &Path, work: &Value) -> Value {
    author(kernel, "collaboration.authorize_workspace", json!({
        "work_ref":work,"client_adapter":"codex","collaboration_path":directory,"operation_key":"group-grant"
    }))["management_ref"].clone()
}

fn fixed_plan(plan: &Value, work: &Value) -> Value {
    json!({"work_ref":work,"proposal_id":plan["proposal_id"],"proposal_sha256":plan["proposal_sha256"]})
}

fn plan_call(plan: &Value, grant: &Value, key: &str) -> Value {
    json!({"management_ref":grant, "proposal_id":plan["proposal_id"],
        "proposal_sha256":plan["proposal_sha256"],"operation_key":key})
}

async fn prepare(
    client: &mut Client, kernel: &Kernel, grant: &Value, action: &str, mut input: Value,
) -> Value {
    if action == "work_changes.apply" {
        input["preview_sha256"] = author(kernel, "work_changes.preview", input.clone())["preview"]["preview_sha256"].clone();
    }
    input["operation_key"] = json!("fixed-domain-change");
    let result = invoke(client, "agent_operations.prepare", json!({
        "management_ref":grant,"action":format!("hetu.{action}"),"input":input,
        "summary":"隔离样本的固定返工","operation_key":format!("prepare-{action}")
    })).await;
    assert_eq!(result["status"], "succeeded", "{result}");
    result["data"].clone()
}

fn approve(kernel: &Kernel, plan: &Value, key: &str) {
    author(kernel, "agent_operations.decide", json!({
        "proposal_id":plan["proposal_id"],"proposal_sha256":plan["proposal_sha256"],
        "expected_state_revision":plan["state_revision"],"decision":"approve","operation_key":key
    }));
}

#[tokio::test]
async fn reviews_partial_work_across_three_workspaces_and_recovers_the_original_commit() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("connection");
    let novel = open(root.path(), "小说", "novel");
    let drama = open(root.path(), "剧本", "drama");
    let video = open(root.path(), "视频", "video");
    let novel_ref = author(&novel, "works.list", json!({"kind":"novel"}))["works"][0]["work_ref"].clone();
    let drama_project = author(&drama, "drama.projects.create", json!({
        "title":"渡口改编","operation_key":"create-drama"
    }));
    let drama_ref = json!({"workspace_id":drama.scope(),"kind":"drama","object_id":drama_project["project"]["project_id"]});
    let video_ref = author(&video, "video.projects.create", json!({
        "title":"渡口视频","brief":"","language_tag":"zh-CN","operation_key":"create-video"
    }))["work_ref"].clone();
    let [novel_grant, drama_grant, video_grant] = [
        grant(&novel, &directory, &novel_ref), grant(&drama, &directory, &drama_ref),
        grant(&video, &directory, &video_ref),
    ];
    let chapter = author(&novel, "documents.create", json!({
        "kind":"novel_chapter","title":"渡口","source_format":"markdown",
        "content":"青铜钥匙🌿。","operation_key":"create-chapter"
    }));
    let directory_trial = |kernel: &Kernel, work_ref: &Value| {
        let basis = author(kernel, "work_changes.baseline", json!({
            "work_ref":work_ref,"selection":{"include_episode_directory":true}
        }));
        let episode = if work_ref["kind"] == "drama" {
            json!({"title":"新的渡口场次","language_tag":"zh-CN"})
        } else {
            json!({"title":"新的渡口片段","brief":"核对线索"})
        };
        json!({"work_ref":work_ref,"baseline":basis["baseline"],"documents":[],
            "structure":{"expected":{"revision":basis["references"]["work"]["revision_ref"]["revision"],
                "sha256":basis["references"]["work"]["sha256"]},"episodes":[{"new_episode":episode}]}})
    };
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let discovery = client.tool("hetu_inspect_collaboration", json!({
        "action":"hetu.work_changes.review_group","include_schema":true,"limit":1
    })).await;
    assert_eq!(discovery["data"]["actions"][0]["effect"], "read", "{discovery}");
    let before = &chapter["revision"];
    let doc_ref = json!({"document_id":before["document_id"],"revision_id":before["revision_id"],"sha256":before["sha256"]});
    let novel_basis = author(&novel, "work_changes.baseline", json!({
        "work_ref":novel_ref,"selection":{"document_ids":[doc_ref["document_id"]]}
    }));
    let novel_plan = prepare(&mut client, &novel, &novel_grant, "work_changes.apply", json!({
        "work_ref":novel_ref,"baseline":novel_basis["baseline"],"documents":[{
            "document_ref":doc_ref,"patches":[{"byte_start":0,"byte_end":"青铜钥匙".len(),"quote":"青铜钥匙","replacement":"银色船铃"}]
        }]
    })).await;
    let drama_plan = prepare(&mut client, &drama, &drama_grant, "work_changes.apply",
        directory_trial(&drama, &drama_ref)).await;
    let video_plan = prepare(&mut client, &video, &video_grant, "work_changes.apply",
        directory_trial(&video, &video_ref)).await;
    approve(&novel, &novel_plan, "approve");
    approve(&drama, &drama_plan, "approve");
    let review = "work_changes.review_group";
    let input = json!({"items":[fixed_plan(&novel_plan, &novel_ref),fixed_plan(&drama_plan, &drama_ref),
        fixed_plan(&video_plan, &video_ref)]});
    let initial = invoke(&mut client, review, input.clone()).await;
    assert_eq!(initial["status"], "succeeded", "{initial}");
    assert_eq!(initial["data"]["completed_count"], 0);
    assert_eq!(initial["data"]["items"][0]["state"], "approved");
    assert_eq!(initial["data"]["items"][2]["state"], "pending");
    let mut duplicate = input.clone();
    duplicate["items"][2] = duplicate["items"][0].clone();
    assert_eq!(invoke(&mut client, review, duplicate).await["error"]["code"], "invalid_input");
    let mut bad_digest = input.clone();
    bad_digest["items"][2]["proposal_sha256"] = json!("0".repeat(64));
    assert_eq!(invoke(&mut client, review, bad_digest).await["error"]["code"], "hetu.stale_evidence");
    let mut wrong_owner = input.clone();
    wrong_owner["items"][2]["work_ref"] = drama_ref.clone();
    let unavailable = invoke(&mut client, review, wrong_owner).await;
    assert_eq!(unavailable["data"]["items"][2]["state"], "unavailable", "{unavailable}");
    assert!(unavailable["data"]["items"][2].get("summary").is_none());
    let mut reversed = input.clone();
    reversed["items"].as_array_mut().unwrap().reverse();
    assert_ne!(invoke(&mut client, review, reversed).await["data"]["group_sha256"], initial["data"]["group_sha256"]);

    let execute = plan_call(&novel_plan, &novel_grant, "execute");
    client.send("tools/call", json!({"name":"hetu_call_action","arguments":{
        "action":"hetu.agent_operations.execute","input":execute
    }}), true).await;
    let read_chapter = || novel.request(json!({"action":"hetu.documents.get","contract_revision":"1",
        "input":{"document_id":doc_ref["document_id"]}}));
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if read_chapter()["data"]["content"] == "银色船铃🌿。" { break; }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }).await.unwrap();
    // 正文已经提交。客户端不消费执行回复，之后从原方案回收结果。
    client.close().await;
    let drama_state = author(&drama, "drama.projects.get", json!({"project_id":drama_ref["object_id"]}));
    author(&drama, "drama.episodes.create", json!({
        "project_ref":{"project_id":drama_ref["object_id"],"revision":drama_state["project"]["revision"],"sha256":drama_state["sha256"]},
        "title":"作者在另一个窗口新建的分集","language_tag":"zh-CN","operation_key":"concurrent"
    }));
    let mut client = Client::start_stable(&directory);
    client.rpc("server/discover", json!({})).await;
    let partial = invoke(&mut client, review, input.clone()).await;
    assert_eq!(partial["data"]["group_sha256"], initial["data"]["group_sha256"], "{partial}");
    assert_eq!(partial["data"]["completed_count"], 1);
    assert_eq!(partial["data"]["items"][0]["state"], "executed");
    assert_eq!(partial["data"]["items"][1]["state"], "approved");
    assert_eq!(partial["data"]["items"][1]["is_current"], false);
    assert_eq!(partial["data"]["items"][2]["state"], "pending");
    let receipt = invoke(&mut client, "agent_operations.execute", execute).await;
    let first = &partial["data"]["items"][0]["change_ref"];
    assert_eq!(receipt["data"]["result"]["change_ref"], *first);
    assert_eq!(invoke(&mut client, "agent_operations.execute", plan_call(&drama_plan, &drama_grant, "stale")).await["error"]["code"], "revision_conflict");
    let restore = prepare(&mut client, &novel, &novel_grant, "work_changes.restore",
        json!({"work_ref":novel_ref,"change_ref":first})).await;
    approve(&novel, &restore, "approve-restore");
    let receipt = invoke(&mut client, "agent_operations.execute", plan_call(&restore, &novel_grant, "execute-restore")).await;
    assert_eq!(receipt["data"]["result"]["change"]["restores"], *first, "{receipt}");
    assert_eq!(read_chapter()["data"]["content"], "青铜钥匙🌿。");
    let mut compensated = input.clone();
    compensated["items"].as_array_mut().unwrap().insert(1, fixed_plan(&restore, &novel_ref));
    let readback = invoke(&mut client, review, compensated).await;
    assert_eq!(readback["data"]["completed_count"], 2, "{readback}");
    assert_eq!(readback["data"]["items"][0]["change_ref"], *first);
    assert_eq!(readback["data"]["items"][1]["change_ref"], receipt["data"]["result"]["change_ref"]);
    assert_eq!(readback["data"]["items"][1]["restores"], *first);
    for grant in [&novel_grant, &drama_grant, &video_grant] {
        assert!(!readback.to_string().contains(grant["grant_id"].as_str().unwrap()));
    }
    author(&video, "collaboration.revoke_management", json!({
        "grant_id":video_grant["grant_id"],"client_adapter":"codex","collaboration_path":directory,"operation_key":"revoke-video"
    }));
    let refused = invoke(&mut client, review, input).await;
    assert_eq!(refused["error"]["code"], "forbidden", "{refused}");
    assert!(refused.get("data").is_none());
    client.close().await;
}
