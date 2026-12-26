import { spawnSync } from "node:child_process";
const configured = process.env.PYTHON_EXECUTABLE?.trim();
const commands = configured ? [[configured]] : process.platform === "win32" ? [["python"], ["py", "-3"]] : [["python3"], ["python"]];
for (const [command, ...prefix] of commands) {
  const result = spawnSync(command, [...prefix, "-B", "-I", "-X", "utf8", "-m", "unittest", "discover", "-s", "services/optimizer", "-p", "test_*.py", "-v"], { stdio: "inherit", shell: false, windowsHide: true });
  if (result.error?.code === "ENOENT") continue;
  if (result.error) console.error("Python tests could not start.");
  process.exit(result.status ?? 1);
}
console.error("Python 3.11+ is required. Install Python or set PYTHON_EXECUTABLE to its executable path.");
process.exit(1);
