import { expect, test } from "bun:test";

test("steering and terminal boundaries survive recovery, delayed dispatch, and stop races", async () => {
  const proc = Bun.spawn([process.execPath, "tests/fixtures/conversation-races-run.ts"], {
    cwd: process.cwd(), stdout: "pipe", stderr: "pipe",
  });
  const [out, err, status] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  expect({ status, err }).toEqual({ status: 0, err: "" });
  expect(out).toContain("PASS: conversation race boundaries");
});
