import { StateEffect, StateField, type ChangeSet, type EditorState, type Text } from "@codemirror/state";
import { invertedEffects } from "@codemirror/commands";
import {manuscriptFormat} from "@hetu/workbench-ui/manuscript-format";

function positions(source: string, document: Text) {
  if (!source.includes("\r")) return (offset: number) => offset;
  const starts = [0];
  for (const match of source.matchAll(/\r\n?|\n/g)) starts.push(match.index! + match[0].length);
  return (offset: number) => {
    const line = document.lineAt(offset);
    return starts[line.number - 1] + offset - line.from;
  };
}

/** CodeMirror 使用逻辑换行；只将实际编辑映射回原文，保留范围外的换行字节。 */
export function applyEditorChanges(source: string, document: Text, changes: ChangeSet) {
  const offset = positions(source, document);
  const separator = source.match(/\r\n?|\n/)?.[0] ?? "\n";
  const parts: string[] = [];
  let cursor = 0;
  changes.iterChanges((from, to, _fromNew, _toNew, inserted) => {
    parts.push(source.slice(cursor, offset(from)), inserted.toString().replace(/\n/g, separator));
    cursor = offset(to);
  });
  parts.push(source.slice(cursor));
  return parts.join("");
}

export const restoreEditorSource = StateEffect.define<string>();
const restoreEditorBreaks = StateEffect.define<readonly string[]>();
export const editorSource = StateField.define<string>({
  create: state => state.doc.toString(),
  update(source, transaction) {
    const restored = transaction.effects.findLast(effect => effect.is(restoreEditorSource));
    if (restored) return restored.value;
    const breaks = transaction.effects.findLast(effect => effect.is(restoreEditorBreaks));
    if (breaks && breaks.value.length === transaction.newDoc.lines - 1)
      return transaction.newDoc.toJSON().map((line, index) => line + (breaks.value[index] ?? "")).join("");
    return transaction.docChanged ? applyEditorChanges(source, transaction.startState.doc, transaction.changes) : source;
  },
});
// 历史只记录换行格式，不为每次键入保留一份完整长文。
export const editorSourceHistory = invertedEffects.of(transaction => {
  if (!transaction.docChanged) return [];
  const source = transaction.startState.field(editorSource);
  if (!source.includes("\r") && !transaction.state.field(editorSource).includes("\r")) return [];
  return [restoreEditorBreaks.of(source.match(/\r\n?|\n/g) ?? [])];
});

export function editorSourceSelection(state: EditorState, from: number, to: number) {
  const source = state.field(editorSource), {from: start, to: end} = editorSourceRange(state, from, to), encoder = new TextEncoder();
  return { byte_start: encoder.encode(source.slice(0, start)).length,
    byte_end: encoder.encode(source.slice(0, end)).length, quote: source.slice(start, end) };
}

export function editorSourceRange(state: EditorState, from: number, to: number) {
  const offset = editorSourcePositions(state);
  return {from: offset(from), to: offset(to)};
}

/** 批量块操作共用一次换行索引，避免逐块重新扫描整篇原稿。 */
export function editorSourcePositions(state: EditorState) {
  return positions(state.field(editorSource), state.doc);
}

/** 普通编辑复制可见文字，原稿模式与明确复制原稿继续保留全部源字节。 */
export function editorClipboardText(state: EditorState, from: number, to: number, formatted: boolean) {
  if (!formatted) return editorSourceSelection(state, from, to).quote;
  const source = state.field(editorSource), offset = positions(source, state.doc), end = offset(to);
  let cursor = offset(from), text = "";
  for (const mark of manuscriptFormat(source).hidden) {
    if (mark.to <= cursor) continue;
    if (mark.from >= end) break;
    text += source.slice(cursor, Math.max(cursor, mark.from));
    cursor = Math.min(end, Math.max(cursor, mark.to));
  }
  return text + source.slice(cursor, end);
}
