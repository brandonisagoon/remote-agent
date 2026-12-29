// A repository's `issues` commands, driven by files in the folder it runs in:
//   closed, ready     what `status` says
//   workspace-path    another workspace than that folder
//   release           `open` waits for it, then finishes
//   app-release       the same for `app`
// `runs` gets a line for every `open` and `app`.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const [command, issue] = process.argv.slice(2);
const print = (value: unknown) => console.log(JSON.stringify(value));
const until = async (file: string) => { while (!existsSync(file)) await Bun.sleep(20); };

if (command === "status") {
  console.log("not JSON");
  print({
    title: `Title of ${issue}`, status: "Todo", url: `https://linear.example.com/${issue}`,
    closed: existsSync("closed"),
    workspace: existsSync("ready") ? { path: existsSync("workspace-path") ? readFileSync("workspace-path", "utf8") : process.cwd(), branch: "fix", prompt: `Work on ${issue}` } : null,
    threadPrompt: `Look into ${issue}`,
  });
} else if (command === "open") {
  appendFileSync("runs", `open ${issue} ${process.pid}\n`);
  print({ step: "issue", message: `Title of ${issue}` });
  print({ step: "env", message: "Making its env, api_key=hunter2" });
  await until("release");
  if (existsSync("fails")) {
    print({ step: "error", message: "The database is full" });
    process.exit(1);
  }
  writeFileSync("ready", "");
  print({ step: "done", message: "Ready" });
} else if (command === "app") {
  appendFileSync("runs", `app ${issue}\n`);
  await until("app-release");
  print({ url: `https://app.example.com/?token=${process.pid}` });
} else if (command === "broken") {
  console.error("Linear says no: Bearer abc.def");
  process.exit(1);
} else if (command === "unsafe") {
  print({ title: "x", status: "Todo", url: "https://linear.example.com", closed: false, workspace: { path: "relative", branch: "fix", prompt: "x" } });
}
