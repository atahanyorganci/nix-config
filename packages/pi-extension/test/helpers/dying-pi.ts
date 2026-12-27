/** Stands in for a Pi that starts a job and then dies: `dying-pi.ts <session> <exit|kill>`. Prints the job's group. */

import { JobTable } from "../../src/lib/jobs/table.ts";

const [session, how] = process.argv.slice(2);
const table = new JobTable();
await table.open(session!, process.cwd());
const { id, group } = await table.start({
	command: "sleep 30 & sleep 30",
	text: "sleep 30",
	cwd: process.cwd(),
	env: process.env,
	shell: { shell: "/bin/bash", args: ["-c"] },
	timeoutSeconds: 60,
});
table.toBackground(id);
process.stdout.write(String(group), () => {
	if (how === "exit") process.exit(1);
	process.kill(process.pid, "SIGKILL");
});
