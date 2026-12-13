import React,{useEffect,useState} from "react";
import engine from "pele/global" with {type:"text"};

// 只传递文本数据。生成的 SVG 只交给图片解码器，不插入聊天 DOM。
const renderScript=`
self.onmessage=({data})=>{
  try{
    const {svg,width,height}=pele.render(data);
    if(width>0&&height>0&&width<=8192&&height<=8192&&width*height<=16000000&&svg.length<=1048576){
      self.postMessage(svg);return;
    }
  }catch{}
  self.postMessage(null);
};`;

export function ChatDiagram({source}:{source:string}){
  const [image,setImage]=useState<string|null>();
  useEffect(()=>{
    const script=URL.createObjectURL(new Blob([engine,"\n",renderScript],{type:"text/javascript"}));
    let worker:Worker;
    try{worker=new Worker(script);}
    catch{setImage(null);return;}
    finally{URL.revokeObjectURL(script);}
    let url:string|undefined;
    const finish=(svg?:string)=>{
      clearTimeout(timer);worker.terminate();
      if(svg)url=URL.createObjectURL(new Blob([svg],{type:"image/svg+xml"}));
      setImage(url??null);
    };
    const timer=setTimeout(()=>finish(),2000);
    worker.onmessage=event=>finish(event.data);
    worker.onerror=()=>finish();
    worker.postMessage(source);
    return ()=>{clearTimeout(timer);worker.terminate();if(url)URL.revokeObjectURL(url);};
  },[source]);
  if(image===undefined)return <div role="status">正在绘制图表</div>;
  if(!image)return <><div role="status">无法绘制图表，已保留源码。</div><pre tabIndex={0} data-chat-code>{source}</pre></>;
  return <img alt="Mermaid 图表" src={image} onError={()=>setImage(null)}/>;
}
