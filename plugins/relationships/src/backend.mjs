let context;
export function apply(value) {
  context = value;
}
export async function invoke(action, input) {
  if (action !== "arrange") throw new Error("未知动作。");
  const request = (action, input) =>
    context.request(action, { ...input, work_ref: context.work_ref });
  const recovered = await request("hetu.extensions.operations.get", {
    operation_key: input.operation_key,
  });
  if (recovered.status === "succeeded" || recovered.error?.code !== "not_found")
    return recovered;
  const baseline = input.baseline;
  const read = await request("hetu.extensions.objects.get", {
    object_id: input.object_id,
    ...(baseline ? {revision: baseline.revision} : {}),
  });
  if (read.status !== "succeeded") return read;
  const object = read.data.object;
  if (baseline && (object.revision !== baseline.revision || read.data.sha256 !== baseline.sha256))
    return {
      spec_version: read.spec_version,
      status: "failed",
      error: {code: "revision_conflict", message: "固定关系图修订与摘要不一致，请重新读取。"},
    };
  // 允许完整图上限为 1000 个节点，保持坐标不超过 Schema 上限。
  const columns = Math.max(4, Math.ceil(object.content.nodes.length / 66));
  const nodes = object.content.nodes.map((node, index) => ({
    ...node,
    x: 150 + (index % columns) * 240,
    y: 110 + Math.floor(index / columns) * 150,
  }));
  return request("hetu.extensions.objects.save", {
    object_id: object.object_id,
    kind: object.kind,
    title: object.title,
    schema_version: object.schema_version,
    content: { ...object.content, nodes },
    expected_revision: object.revision,
    expected_sha256: read.data.sha256,
    operation_key: input.operation_key,
  });
}
