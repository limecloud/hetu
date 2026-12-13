import {parser as css} from "@lezer/css";
import {parser as html} from "@lezer/html";
import {parser as javascript} from "@lezer/javascript";

const typescript=javascript.configure({dialect:"ts"});
const jsx=javascript.configure({dialect:"jsx"});
const tsx=javascript.configure({dialect:"ts jsx"});

export function scriptParser(language:string){
  switch(language.toLowerCase()){
    case "jsx": return jsx;
    case "tsx": return tsx;
    case "html": case "htm": return html;
    case "css": return css;
    case "js": case "mjs": case "cjs": case "javascript": return javascript;
    case "ts": case "mts": case "cts": case "typescript": return typescript;
  }
}
