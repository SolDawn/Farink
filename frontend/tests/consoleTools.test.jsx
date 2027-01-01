import {afterEach,beforeEach,expect,test,vi} from "vitest";
import {cleanup,fireEvent,render,screen} from "@testing-library/react";
import {ReviewPaste,HistoryDialog,favorite,scheme,useProfile} from "../src/components/ConsoleTools";
import {recordCommand} from "../src/lib/commandHistory";
import {readSnippets} from "../src/lib/snippets";

beforeEach(()=>{
  HTMLDialogElement.prototype.showModal ??= function(){this.open=true};
  HTMLDialogElement.prototype.close ??= function(){this.open=false};
});
afterEach(()=>{cleanup();localStorage.clear()});
test("paste preview normalizes CRLF and does not submit until confirmed",()=>{
  const send=vi.fn();
  render(<ReviewPaste text={"$ echo one\r\n$ echo two\r\n"} close={vi.fn()} send={send}/>);
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText("移除提示符"));
  fireEvent.click(screen.getByText("粘贴"));
  expect(send).toHaveBeenCalledWith("echo one\necho two");
});
test("rerun shows exact text and requires confirmation",()=>{
  const send=vi.fn();
  render(<ReviewPaste rerun text="echo hello" close={vi.fn()} send={send}/>);
  expect(send).not.toHaveBeenCalled();
  expect(screen.queryByRole("checkbox")).toBeNull();
  fireEvent.click(screen.getByText("运行"));
  expect(send).toHaveBeenCalledWith("echo hello");
});
test("history filters by host and fuzzy query",()=>{
  recordCommand("host-a","echo alpha",true);
  recordCommand("host-b","echo bravo",true);
  const fill=vi.fn();
  render(<HistoryDialog host="host-a" fill={fill} close={vi.fn()}/>);
  expect(screen.queryByText("echo bravo")).toBeNull();
  fireEvent.change(screen.getByRole("textbox"),{target:{value:"eap"}});
  fireEvent.click(screen.getByText("echo alpha"));
  expect(fill).toHaveBeenCalledWith("echo alpha");
});
test("snippet favorites deduplicate and reject multiline input",()=>{
  favorite("echo safe");
  favorite("echo safe");
  favorite("echo one\necho two");
  expect(readSnippets().filter(s=>s.command.startsWith("echo"))).toHaveLength(1);
});
test("terminal profile updates same-host peers only",()=>{
  function Peer({id}){
    const [p,save]=useProfile(id);
    return <button onClick={()=>save({scheme:"Dracula"})}>{scheme(p,"light").background}</button>
  }
  render(<><Peer id="x"/><Peer id="x"/><Peer id="y"/></>);
  fireEvent.click(screen.getAllByRole("button")[0]);
  expect(screen.getAllByText("#282a36")).toHaveLength(2);
});