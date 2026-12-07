// Entry point for the Windows native build (scriptc only; Node never loads this file):
//   scriptc build src/windows.ts --ffi ffi/windows.json -o dist/freehand.exe
//
// scriptc's process.stdin.setRawMode on Windows only clears line input, echo and Ctrl-C
// processing. It never sets ENABLE_VIRTUAL_TERMINAL_INPUT, so the console turns no arrow,
// Home/End or Page key into an escape sequence and those keys never reach the app. Node
// (libuv) does the equivalent for raw mode, which is why `node src/cli.ts` works. After
// the UI enters raw mode, this sets the console input mode libuv uses for raw TTYs.
import { main } from "./cli.ts"
import { terminalHooks } from "./terminal-hooks.ts"

declare function GetStdHandle(which: number): bigint
declare function SetConsoleMode(handle: bigint, mode: number): number

const STD_INPUT_HANDLE = 0xfffffff6 // (DWORD)-10
const ENABLE_WINDOW_INPUT = 0x0008
const ENABLE_VIRTUAL_TERMINAL_INPUT = 0x0200

terminalHooks.afterEnter = () => {
  SetConsoleMode(GetStdHandle(STD_INPUT_HANDLE), ENABLE_WINDOW_INPUT | ENABLE_VIRTUAL_TERMINAL_INPUT)
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(`freehand: ${e instanceof Error ? e.message : e}`)
    process.exit(1)
  },
)
