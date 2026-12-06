export type PaneDirection="right"|"left"|"down"|"up";
export type PaneTree={id:string}|{id:string;direction:"right"|"down";ratio:number;first:PaneTree;second:PaneTree};
export type PaneRect={x:number;y:number;width:number;height:number};
export const paneLeaves=(tree:PaneTree):string[]=>"first" in tree?[...paneLeaves(tree.first),...paneLeaves(tree.second)]:[tree.id];

export function paneSplitEdge(body: PaneRect, x: number, y: number): PaneDirection | undefined {
  if (body.width <= 0 || body.height <= 0 || x < body.x || x > body.x + body.width || y < body.y || y > body.y + body.height) return;
  if (x < body.x + body.width * .2) return "left";
  if (x > body.x + body.width * .8) return "right";
  if (y < body.y + body.height * .2) return "up";
  if (y > body.y + body.height * .8) return "down";
}

export function paneSiblingAtEdge(tree: PaneTree, target: string, direction: PaneDirection): string | undefined {
  if (!("first" in tree)) return;
  const near = direction === tree.direction;
  const opposite = tree.direction === "right" ? "left" : "up";
  if (near || direction === opposite) {
    const anchor = near ? tree.first : tree.second;
    const sibling = near ? tree.second : tree.first;
    if (!("first" in anchor) && anchor.id === target && !("first" in sibling)) return sibling.id;
  }
  return paneSiblingAtEdge(tree.first, target, direction) ?? paneSiblingAtEdge(tree.second, target, direction);
}

export function splitPane(tree:PaneTree,id:string,next:string,direction:PaneDirection):PaneTree{
  if(tree.id===id&&!('first' in tree))return {id:"split-"+next,direction:direction==="right"||direction==="left"?"right":"down",ratio:.5,first:direction==="left"||direction==="up"?{id:next}:tree,second:direction==="left"||direction==="up"?tree:{id:next}};
  return 'first' in tree?{...tree,first:splitPane(tree.first,id,next,direction),second:splitPane(tree.second,id,next,direction)}:tree;
}
export function removePane(tree:PaneTree,id:string):PaneTree|undefined{
  if(!('first' in tree))return tree.id===id?undefined:tree;
  const first=removePane(tree.first,id),second=removePane(tree.second,id);
  return first&&second?{...tree,first,second}:first??second;
}
export function sizePane(tree:PaneTree,id:string,ratio:number):PaneTree{
  if(!('first' in tree))return tree;
  return {...tree,ratio:tree.id===id?Math.max(.15,Math.min(.85,ratio)):tree.ratio,first:sizePane(tree.first,id,ratio),second:sizePane(tree.second,id,ratio)};
}
export function equalizePanes(tree:PaneTree):PaneTree{
  return 'first' in tree?{...tree,ratio:.5,first:equalizePanes(tree.first),second:equalizePanes(tree.second)}:tree;
}
export function paneGeometry(tree:PaneTree,box:PaneRect={x:0,y:0,width:100,height:100},leaves=new Map<string,PaneRect>(),dividers:{tree:Extract<PaneTree,{first:PaneTree}>;box:PaneRect;at:number}[]=[]){
  if(!('first' in tree)){leaves.set(tree.id,box);return {leaves,dividers};}
  const horizontal=tree.direction==="right",extent=horizontal?box.width:box.height,firstExtent=extent*tree.ratio;
  dividers.push({tree,box,at:(horizontal?box.x:box.y)+firstExtent});
  paneGeometry(tree.first,{...box,...(horizontal?{width:firstExtent}:{height:firstExtent})},leaves,dividers);
  paneGeometry(tree.second,{...box,...(horizontal?{x:box.x+firstExtent,width:extent-firstExtent}:{y:box.y+firstExtent,height:extent-firstExtent})},leaves,dividers);
  return {leaves,dividers};
}
