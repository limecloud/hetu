import React from "react";
import {Icon} from "./icons.tsx";

type Props={children:React.ReactNode;resetKey:string;title?:string;description?:string;active?:boolean};
type State={failed:boolean;resetKey:string};

/** 只恢复当前显示层；会话、事务和本机恢复稿仍由原Owner持有。 */
export class SurfaceErrorBoundary extends React.Component<Props,State>{
  state:State={failed:false,resetKey:this.props.resetKey};
  static getDerivedStateFromProps(props:Props,state:State){return props.resetKey===state.resetKey?null:{failed:false,resetKey:props.resetKey};}
  static getDerivedStateFromError(){return {failed:true};}
  render(){
    if(!this.state.failed)return this.props.children;
    return <SurfaceRecovery title={this.props.title??"此工作面暂时无法显示"} description={this.props.description??"其他工作面可继续使用。"} active={this.props.active!==false} onRetry={()=>this.setState({failed:false})}/>;
  }
}
function SurfaceRecovery({title,description,active,onRetry}:{title:string;description:string;active:boolean;onRetry():void}){
  const button=React.useRef<HTMLButtonElement>(null),focused=React.useRef(false);
  React.useLayoutEffect(()=>{if(active&&!focused.current&&button.current?.checkVisibility({visibilityProperty:true})){focused.current=true;button.current.focus({preventScroll:true});}},[active]);
  return <div className="surface-recovery" role="alert" aria-label={title}>
    <span className="surface-recovery-icon"><Icon name="triangle-alert" size={16}/></span>
    <div><strong>{title}</strong><p>{description}</p></div>
    <button ref={button} type="button" onClick={onRetry}><Icon name="refresh" size={14}/>重新显示</button>
  </div>;
}
