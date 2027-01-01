import {useEffect,useState} from "react";
import {ModalDialog} from "./ModalDialog";
import {getLanguage} from "../lib/i18n";
import {readPreference,writePreference} from "../lib/preferences";
import {XTERM_THEMES} from "../lib/terminalTheme";
import {containsCommandCredential,listCompletionCommands} from "../lib/commandHistory";
import {readStoredSnippets,writeSnippets,MAX_SNIPPETS} from "../lib/snippets";
import type {ResolvedTheme} from "../lib/settings";

export const tx=(zh:string,en:string)=>getLanguage()==="en"?en:zh;
const palette:Record<string,string[]>={
  "One Dark":["#282c34","#abb2bf","#61afef","#98c379","#e06c75","#e5c07b"],
  Dracula:["#282a36","#f8f8f2","#bd93f9","#50fa7b","#ff5555","#f1fa8c"],
  Nord:["#2e3440","#eceff4","#88c0d0","#a3be8c","#bf616a","#ebcb8b"],
  Solarized:["#002b36","#93a1a1","#268bd2","#859900","#dc322f","#b58900"],
  "Tokyo Night":["#1a1b26","#c0caf5","#7aa2f7","#9ece6a","#f7768e","#e0af68"]
};
const defaults={scheme:"auto",cursor:"block" as "bar"|"block"|"underline",blink:false,color:"",height:1.5,spacing:0,padding:0,details:true,find:"f",history:"h",bottom:"j",clear:"k"};
export type Profile=typeof defaults;
export function parseProfile(raw: string | null): Profile {
  let data: Partial<Profile>;
  try { data = JSON.parse(raw || "{}"); } catch { return defaults; }
  if (!data || typeof data !== "object") return defaults;
  const result = { ...defaults };
  if (typeof data.scheme === "string" && ["dark", "light", ...Object.keys(palette)].includes(data.scheme)) result.scheme = data.scheme;
  if (data.cursor === "bar" || data.cursor === "underline") result.cursor = data.cursor;
  if (typeof data.color === "string" && /^#[a-f0-9]{6}$/i.test(data.color)) result.color = data.color;
  if (typeof data.details === "boolean") result.details = data.details;
  if (typeof data.blink === "boolean") result.blink = data.blink;
  if (typeof data.height === "number" && data.height >= 1 && data.height <= 2) result.height = data.height;
  for (const k of ["spacing", "padding"] as const) {
    const value = data[k];
    if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= (k === "spacing" ? 5 : 24)) result[k] = value;
  }
  for (const key of ["find", "history", "bottom", "clear"] as const) {
    const value = data[key];
    if (typeof value === "string" && /^[bfghijklnoprstu]$/.test(value)) result[key] = value;
  }
  if (new Set([result.history, result.bottom, result.clear]).size !== 3) {
    result.history = defaults.history;
    result.bottom = defaults.bottom;
    result.clear = defaults.clear;
  }
  return result;
}
export function useProfile(id:string){
  const key="farink.console."+id;
  const read = () => parseProfile(readPreference(key));
  const [p,set]=useState(read);
  useEffect(()=>{const sync=()=>set(read());window.addEventListener(key,sync);return ()=>window.removeEventListener(key,sync)},[key]);
  return [p,(patch:Partial<Profile>)=>{writePreference(key,JSON.stringify({...read(),...patch}));window.dispatchEvent(new Event(key))}] as const;
}
export function scheme(p:Profile,theme:ResolvedTheme){
  const [background,foreground,blue,green,red,yellow]=palette[p.scheme]??[];
  const base=XTERM_THEMES[p.scheme==="dark"||p.scheme==="light"?p.scheme:background?"dark":theme];
  return {...base,...(background?{background,foreground,blue,green,red,yellow,cursor:foreground,cursorAccent:background}:{}),...(p.color?{cursor:p.color}:{})};
}
export function ProfileDialog({p,save,close}:{p:Profile;save:(patch:Partial<Profile>)=>void;close:()=>void}){
  const title=tx("此主机的终端设置","Host terminal settings");
  return <ModalDialog label={title} className="console-modal" onCancel={close}>
    <header className="modal-head">{title}</header><div className="modal-body console-fields">
    <label>{tx("主题","Theme")}<select value={p.scheme} onChange={e=>save({scheme:e.target.value})}>
    <option value="auto">{tx("跟随应用","Auto")}</option><option value="dark">Farink Dark</option><option value="light">Farink Light</option>
    {Object.keys(palette).map(s=><option key={s}>{s}</option>)}</select></label>
    <label>{tx("光标","Cursor")}<select value={p.cursor} onChange={e=>save({cursor:e.target.value as Profile["cursor"]})}>{["block","bar","underline"].map(s=><option key={s}>{s}</option>)}</select>
    <input type="color" value={p.color||"#87cefa"} onChange={e=>save({color:e.target.value})}/></label>
    <label>{tx("闪烁","Blink")}<input type="checkbox" checked={p.blink} onChange={e=>save({blink:e.target.checked})}/></label>
    <label>{tx("详细状态栏","Detailed status")}<input type="checkbox" checked={p.details} onChange={e=>save({details:e.target.checked})}/></label>
    {(["height","spacing","padding"] as const).map((k,i)=><label key={k}>{[tx("行高","Height"),tx("字距","Spacing"),tx("内边距","Padding")][i]} {p[k]}
    <input type="range" min={i?0:1} max={[2,5,24][i]} step={i?1:0.1} value={p[k]} onChange={e=>save({[k]:+e.target.value})}/></label>)}
    {(["find","history","bottom","clear"] as const).map((k,i)=><label key={k}>{[tx("搜索","Find"),tx("历史","History"),tx("到底部","Bottom"),tx("清屏","Clear")][i]} · Ctrl/⌘ {i?"Shift":""}
    <select value={p[k]} onChange={e=>save({[k]:e.target.value})}>{Array.from("bfghijklnoprstu").map(c=><option key={c} value={c} disabled={i>0&&p[k]!==c&&[p.history,p.clear,p.bottom].includes(c)}>{c.toUpperCase()}</option>)}</select></label>)}
    </div><footer className="modal-foot"><button className="btn ghost" onClick={()=>save(defaults)}>{tx("恢复默认","Reset")}</button><button className="btn" onClick={close}>{tx("完成","Done")}</button></footer></ModalDialog>
}
export function ReviewPaste({text,send,close,rerun}:{rerun?:boolean;text:string;send:(s:string)=>void;close:()=>void}){
  const [trim,setTrim]=useState(true),[strip,setStrip]=useState(false);
  let value=text.replace(/\r\n?/g,"\n");
  if(strip)value=value.replace(/^(?:\$ |>>> |PS [^>\n]+> )/gm,"");
  if(trim&&!rerun)value=value.replace(/\n+$/,"");
  const title=rerun?tx("确认再次运行","Confirm rerun"):tx("确认粘贴 · 中间换行可能立即执行命令","Review paste · embedded newlines may run commands");
  return <ModalDialog className="console-modal" label={title} onCancel={close}><header className="modal-head">{title}</header>
    <div className="modal-body"><pre>{value}</pre>{value.split("\n").length} {tx("行","lines")}
    {!rerun&&<><label><input type="checkbox" checked={trim} onChange={e=>setTrim(e.target.checked)}/>{tx("去掉末尾换行","Trim trailing newline")}</label>
    <label><input type="checkbox" checked={strip} onChange={e=>setStrip(e.target.checked)}/>{tx("移除提示符","Strip prompts")}</label></>}</div>
    <footer className="modal-foot"><button className="btn ghost" data-initial-focus="" onClick={close}>{tx("取消","Cancel")}</button><button className="btn" disabled={!value} onClick={()=>send(value)}>{rerun?tx("运行","Run"):tx("粘贴","Paste")}</button></footer></ModalDialog>
}
export function favorite(command:string){
  try{
    const list=readStoredSnippets();
    if(!command.trim()||containsCommandCredential(command)||/[\x00-\x1f\x7f]/.test(command))return tx("无法收藏敏感或多行内容","Cannot save sensitive or multiline text");
    if(list.some(x=>x.command===command))return tx("已经收藏","Already saved");
    if(list.length>=MAX_SNIPPETS)return tx("常用命令已满","Snippet limit reached");
    writeSnippets([{id:crypto.randomUUID(),name:command.slice(0,32),command},...list]);
    return tx("已加入常用命令","Saved to snippets");
  }catch{return tx("收藏失败","Save failed")}
}
export function HistoryDialog({host,fill,close}:{host:string;fill:(s:string)=>void;close:()=>void}){
  const [q,set]=useState("");
  const [items]=useState(()=>listCompletionCommands().filter(x=>x.hostKey===host));
  const title=tx("本机连接的命令历史 · 仅填入","Host history · insert only");
  return <ModalDialog className="console-modal" label={title} onCancel={close}><header className="modal-head">{title}</header><div className="modal-body">
    <input className="input" data-initial-focus="" placeholder={tx("模糊搜索","Fuzzy search")} value={q} onChange={e=>set(e.target.value)}/>
    {items.filter(x=>{let i=0;for(const c of x.command.toLowerCase())if(c===q.toLowerCase()[i])i++;return i===q.length}).slice(0,50).map(x=><button className="history-line" key={x.command} onClick={()=>fill(x.command)}>{x.command}</button>)}
    </div><footer className="modal-foot"><button className="btn" onClick={close}>{tx("关闭","Close")}</button></footer></ModalDialog>
}