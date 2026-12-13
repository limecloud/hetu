import React,{useRef,useState} from "react";
import {IconButton} from "@hetu/workbench-ui";

type Point={x:number;y:number};
type Mark=Point&{width:number;height:number;text:string};
const clamp=(n:number)=>Math.min(1,Math.max(0,n));
function moved(row:Mark,dx:number,dy:number):Mark{
 return {...row,x:Math.min(1-row.width,clamp(row.x+dx)),y:Math.min(1-row.height,clamp(row.y+dy))};
}
function position(event:React.PointerEvent):Point{
 const rect=event.currentTarget.getBoundingClientRect();
 return {x:clamp((event.clientX-rect.left)/rect.width),y:clamp((event.clientY-rect.top)/rect.height)};
}
function mark(a:Point,b:Point):Mark{
 const width=Math.abs(b.x-a.x),height=Math.abs(b.y-a.y);
 return width<0.01&&height<0.01?{...a,width:0,height:0,text:""}:
  {x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width,height,text:""};
}

async function renderNotes(image:HTMLImageElement,notes:Mark[],name:string){
 const scale=Math.min(1,2048/Math.max(image.naturalWidth,image.naturalHeight));
 const w=Math.max(1,Math.round(image.naturalWidth*scale)),h=Math.max(1,Math.round(image.naturalHeight*scale));
 const canvas=document.createElement("canvas"),ctx=canvas.getContext("2d");
 if(!ctx)throw Error("无法绘制批注副本。");
 const font="20px sans-serif",lines:string[]=[];
 canvas.width=Math.max(640,w);ctx.font=font;
 const segmenter=new Intl.Segmenter(undefined,{granularity:"grapheme"});
 for(const [index,note] of notes.entries()){
  let line=`${index+1}. `,size=ctx.measureText(line).width;
  for(const {segment} of segmenter.segment(note.text.trim())){
   const advance=ctx.measureText(segment).width;
   if(segment==="\n"||size+advance>canvas.width-40){lines.push(line);line="";size=0;}
   if(segment!=="\n"){line+=segment;size+=advance;}
  }
  lines.push(line);
 }
 const height=h+32+lines.length*30;
 if(height>8192)throw Error("批注过长，请分批加入。");
 canvas.height=height;
 ctx.fillStyle="#fff";ctx.fillRect(0,0,canvas.width,canvas.height);
 const left=(canvas.width-w)/2;
 ctx.drawImage(image,left,0,w,h);
 ctx.font=font;ctx.fillStyle="#202020";
 lines.forEach((line,i)=>ctx.fillText(line,20,h+34+i*30));
 ctx.textAlign="center";ctx.textBaseline="middle";
 notes.forEach((note,i)=>{
  const x=left+note.x*w,y=note.y*h;
  ctx.strokeStyle="#ce2c31";ctx.lineWidth=3;
  if(note.width||note.height)ctx.strokeRect(x,y,note.width*w,note.height*h);
  const cx=Math.max(17,Math.min(canvas.width-17,x)),cy=Math.max(17,Math.min(h-17,y));
  ctx.beginPath();ctx.arc(cx,cy,15,0,Math.PI*2);ctx.fillStyle=ctx.strokeStyle;ctx.fill();
  ctx.strokeStyle="#fff";ctx.lineWidth=2;ctx.stroke();ctx.fillStyle="#fff";ctx.fillText(String(i+1),cx,cy);
 });
 const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,"image/png"));
 if(!blob)throw Error("批注副本生成失败。");
 return new File([blob],name.replace(/\.[^.]+$/,"")+"-批注.png",{type:"image/png"});
}

export function useAttachmentNotes(name:string,image:React.RefObject<HTMLImageElement>,add:((file:File)=>void)|undefined,close:()=>void){
 const [editing,setEditing]=useState(false),[notes,setNotes]=useState<Mark[]>([]),[preview,setPreview]=useState<Mark>();
 const [discard,setDiscard]=useState(false),[saving,setSaving]=useState(false),[error,setError]=useState("");
 const drag=useRef<{id:number;start:Point;index?:number}>(),latest=useRef(add);latest.current=add;
 const update=(index:number,next:Mark)=>setNotes(rows=>rows.map((row,i)=>i===index?{...row,x:next.x,y:next.y}:row));
 const sample=(event:React.PointerEvent)=>{
  const {start,index}=drag.current!,end=position(event);
  return index===undefined?mark(start,end):moved(notes[index],end.x-start.x,end.y-start.y);
 };
 const dismiss=()=>{if(!saving){if(notes.length)setDiscard(true);else close();}};
 const save=async()=>{
  const source=image.current;
  if(!source||saving||!add)return;
  setSaving(true);setError("");
  try{
   const file=await renderNotes(source,notes,name);
   if(image.current!==source||!latest.current)throw Error("原输入已变化，请核对附件。");
   latest.current(file);close();
  }catch(e){setError((e as Error).message);setSaving(false);}
 };
 const layer=(style:React.CSSProperties)=><div aria-label="图片批注区域" className="attachment-note-layer" style={{...style,pointerEvents:editing&&!saving&&!discard?"auto":"none"}}
  onPointerDown={event=>{
   const handle=(event.target as HTMLElement).closest<HTMLButtonElement>("button[data-index]");
   if(event.button||drag.current||(!handle&&notes.length>=32))return;
   event.currentTarget.setPointerCapture(event.pointerId);
   drag.current={id:event.pointerId,start:position(event),index:handle?Number(handle.dataset.index):undefined};
  }} onPointerMove={event=>{if(drag.current?.id===event.pointerId)setPreview(sample(event));}}
  onPointerUp={event=>{
   if(drag.current?.id!==event.pointerId)return;
   const next=sample(event),index=drag.current.index;
   if(index===undefined)setNotes([...notes,next]);else update(index,next);
   setPreview(undefined);drag.current=undefined;
  }} onLostPointerCapture={()=>{drag.current=undefined;setPreview(undefined);}}>
   {(preview&&drag.current?.index===undefined?[...notes,preview]:notes).map((original,i)=>{
    const row=preview&&drag.current?.index===i?preview:original;
    return <span key={i} style={{left:row.x*100+"%",top:row.y*100+"%",width:row.width*100+"%",height:row.height*100+"%"}}>
     <button type="button" data-index={i} aria-label={`移动批注 ${i+1}`} disabled={!editing||saving||discard||i>=notes.length} onKeyDown={event=>{
      const dx=Number(event.key==="ArrowRight")-Number(event.key==="ArrowLeft"),dy=Number(event.key==="ArrowDown")-Number(event.key==="ArrowUp");
      if(!dx&&!dy)return;
      event.preventDefault();event.stopPropagation();
      if(!drag.current)update(i,moved(row,dx/100,dy/100));
     }}>{i+1}</button>
    </span>;
   })}
  </div>;
 const panel=(editing||notes.length>0)?<section className="attachment-note-panel" aria-label="图片批注" onKeyDown={e=>{if(e.key!=="Escape")e.stopPropagation();}}>
  {discard?<><span>放弃这些批注？</span><button type="button" onClick={()=>setDiscard(false)}>继续编辑</button><button type="button" onClick={close}>放弃批注</button></>:<>
   <div>{notes.map((note,i)=><label key={i}>{i+1}<textarea autoFocus aria-label={`批注 ${i+1}`} rows={2} disabled={saving} maxLength={2000} value={note.text} onChange={event=>setNotes(notes.map((row,j)=>i===j?{...row,text:event.target.value}:row))}/><IconButton icon="trash" label={`删除批注 ${i+1}`} disabled={saving} onClick={()=>setNotes(notes.filter((_,j)=>i!==j))}/></label>)}</div>
   {error&&<span role="alert">{error}</span>}
   <button type="button" className="primary" disabled={!add||saving||!notes.length||notes.some(row=>!row.text.trim())} onClick={()=>void save()}>加入批注副本</button>
  </>}
 </section>:null;
 return {dismiss,layer,panel,button:add||notes.length?<IconButton icon="pencil" label="批注图片" aria-pressed={editing} disabled={saving||discard} onClick={()=>setEditing(!editing)}/>:null};
}
