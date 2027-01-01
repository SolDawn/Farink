import {createContext,useContext} from "react";

export const TerminalLatency=createContext<number|null>(null);
export function LatencyReading(){
  const ms=useContext(TerminalLatency);
  return ms===null?null:<span>{Math.round(ms)} ms</span>;
}
