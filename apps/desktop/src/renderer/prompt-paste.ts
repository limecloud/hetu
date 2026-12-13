import type {ClipboardEvent} from "react";

const rtl=/[\p{sc=Arabic}\p{sc=Hebrew}\p{sc=Thaana}\p{sc=Syriac}\p{sc=Nko}\p{sc=Adlam}]/u;
const joining=/[\p{sc=Arabic}\p{sc=Syriac}\p{sc=Nko}\u0900-\u0fff\u1000-\u109f\u1780-\u17ff\p{sc=Mongolian}]/u;
const invisible=/[\p{Default_Ignorable_Code_Point}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufff9-\ufffb\ud800-\udfff]/u;
// 三种地区旗帜使用完整的标签序列，先按整体识别。
const flag=/\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/u;
const candidates=new RegExp(`${flag.source}|${invisible.source}`,"gu");

function keepMark(mark:string,before:string,after:string,bidirectional:boolean){
  if(mark.length>2)return true;
  if(/[\u061c\u200e\u200f]/u.test(mark))return bidirectional&&!/[\u061c\u200e\u200f]/u.test(before);
  if(mark==="\u200d"&&/[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f]/u.test(before)&&/\p{Extended_Pictographic}/u.test(after))return true;
  if(mark==="\u200d"||mark==="\u200c")return joining.test(before)&&!invisible.test(after);
  if(mark==="\ufe0f"||mark==="\ufe0e")return /\p{Emoji}/u.test(before);
  if(/[\u180b-\u180d\u180f]/u.test(mark))return /\p{sc=Mongolian}/u.test(before);
  if(/[\u{e0100}-\u{e01ef}]/u.test(mark))return /\p{Ideographic}/u.test(before);
  return /[\ufe00-\ufe02]/u.test(mark)&&/[\p{Ideographic}\p{Sm}\p{sc=Myanmar}0、。]/u.test(before);
}

export function cleanPromptPaste(text:string,notify:(message:string)=>void){
  const normalized=text.replace(/\r\n?|[\u2028\u2029]/g,"\n");
  if(!invisible.test(normalized))return normalized;
  const bidirectional=rtl.test(normalized);
  let removed=0,previous="",end=0,start=0,clean="";
  // 逐段保留原文，避免长粘贴为每个隐藏字符同时分配替换参数。
  for(const match of normalized.matchAll(candidates)){
    const mark=match[0],at=match.index;
    if(at>end){
      const pair=/[\udc00-\udfff]/.test(normalized[at-1])&&/[\ud800-\udbff]/.test(normalized[at-2]);
      previous=normalized.slice(at-(pair?2:1),at);
    }
    end=at+mark.length;
    const next=normalized.codePointAt(end);
    if(keepMark(mark,previous,next===undefined?"":String.fromCodePoint(next),bidirectional)){
      previous=mark;
      continue;
    }
    if(at>start)clean+=normalized.slice(start,at);
    start=end;removed++;
  }
  if(removed)notify(`粘贴内容中有隐藏字符，已移除 ${removed} 个，请核对后发送。`);
  return clean+normalized.slice(start);
}

export function pastePromptField(event:ClipboardEvent,notify:(message:string)=>void){
  const field=event.target;
  if(!(field instanceof HTMLTextAreaElement||field instanceof HTMLInputElement&&field.type==="text")||field.readOnly||field.matches(":disabled"))return;
  const text=event.clipboardData.getData("text/plain"),clean=cleanPromptPaste(text,notify);
  if(clean===text)return;
  event.preventDefault();
  if(!clean)return;
  const start=field.selectionStart!,end=field.selectionEnd!;
  if(field.maxLength>=0&&field.value.length-(end-start)+clean.length>field.maxLength){notify("粘贴内容过长，请分段粘贴。");return;}
  field.setRangeText(clean,start,end,"end");
  field.dispatchEvent(new Event("input",{bubbles:true}));
}
