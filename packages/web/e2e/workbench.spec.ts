import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { parseElf } from "@benchtop-riscv/elf";

const fixture = fileURLToPath(
  new URL("../../../tests/fixtures/riscv-tests/rv32ui-p-add", import.meta.url),
);

test("loads, steps and runs an ELF to pass, then resets it", async ({ page }) => {
  await page.goto("./");
  const run = page.getByRole("button", { name: "Run", exact: true });
  const step = page.getByRole("button", { name: "Step", exact: true });
  const pause = page.getByRole("button", { name: "Pause", exact: true });
  const reset = page.getByRole("button", { name: "Reset", exact: true });
  const instruction = page.getByRole("region", { name: "Current instruction" }).getByRole("code");
  const pcRow = page.getByRole("row").filter({
    has: page.getByRole("rowheader", { name: "pc", exact: true }),
  });
  const pc = pcRow.getByRole("code");
  const zeroRow = page.getByRole("row").filter({
    has: page.getByRole("rowheader", { name: "x0", exact: true }),
  });
  await expect(run).toBeDisabled();
  await expect(step).toBeDisabled();
  await expect(pause).toBeDisabled();
  await expect(reset).toBeDisabled();
  await expect(page.getByLabel("ELF file", { exact: true })).toBeEnabled();
  await page.getByLabel("ELF file", { exact: true }).setInputFiles(fixture);
  await expect(page.getByLabel("Loaded file", { exact: true })).toHaveText("rv32ui-p-add");
  await expect(page.getByLabel("Execution status")).toHaveText("loaded");
  await expect(pc).toHaveText("0x80000000");
  await expect(page.locator(".instret")).toHaveText("0");
  await expect(instruction).toContainText("0x80000000: 0x0500006f");
  await expect(instruction).toContainText("j");
  await step.click();
  await expect(pc).toHaveText("0x80000050");
  await expect(pcRow).toHaveClass("changed");
  await expect(pcRow).toMatchAriaSnapshot(`
    - row:
      - cell "0x80000050 changed":
        - code: "0x80000050"
        - text: changed
  `);
  expect(await pcRow.ariaSnapshot()).not.toContain("●");
  expect(await zeroRow.ariaSnapshot()).not.toMatch(/\bchanged\b/i);
  await expect(page.locator(".instret")).toHaveText("1");
  await expect(page.getByLabel("Execution status")).toHaveText("paused");
  await run.click();
  await expect(page.getByLabel("Execution status")).toHaveText("halted · exit code 0 (pass)");
  await expect(run).toBeDisabled();
  await expect(step).toBeDisabled();
  await expect(pause).toBeDisabled();
  await reset.click();
  await expect(page.getByLabel("Execution status")).toHaveText("loaded");
  await expect(pc).toHaveText("0x80000000");
  await expect(page.locator(".instret")).toHaveText("0");
  // Selecting the same file again must fire another load.
  await step.click();
  await expect(page.locator(".instret")).toHaveText("1");
  await page.getByLabel("ELF file", { exact: true }).setInputFiles(fixture);
  await expect(page.locator(".instret")).toHaveText("0");
});

test("reports a non-ELF load and recovers with a valid file", async ({ page }) => {
  await page.goto("./");
  const input = page.getByLabel("ELF file", { exact: true });
  await expect(input).toBeEnabled();
  const bad = {
    name: "not-an-elf.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("This is not an ELF file.\n"),
  };
  await input.setInputFiles(bad);
  await expect(page.getByRole("alert")).toContainText("loadError");
  await expect(page.getByRole("alert")).toContainText("not-an-elf.txt");
  await expect(page.getByRole("button", { name: "Step", exact: true })).toBeDisabled();
  await expect(input).toBeEnabled();
  await input.setInputFiles(fixture);
  await expect(page.getByLabel("Execution status")).toHaveText("loaded");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await input.setInputFiles(bad);
  await expect(page.getByRole("alert")).toContainText("not-an-elf.txt");
  await expect(page.getByLabel("Loaded file", { exact: true })).toHaveText("rv32ui-p-add");
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await expect(page.locator(".instret")).toHaveText("1");
});

test("shows a Worker load fault and keeps the previous program name", async ({ page }) => {
  await page.route("**/assets/machine.worker-*.js", async (route) => {
    const response = await route.fetch();
    // Detach the replacement buffer before the Worker host tries to open it.
    const faultInjection = `
      addEventListener("message", ({ data }) => {
        if (data.type === "load" && data.name === "fault.elf") {
          structuredClone(data.image, { transfer: [data.image] });
        }
      });
    `;
    await route.fulfill({ response, body: faultInjection + (await response.text()) });
  });

  await page.goto("./");
  const input = page.getByLabel("ELF file", { exact: true });
  const status = page.getByLabel("Execution status");
  const fileName = page.getByLabel("Loaded file", { exact: true });
  await expect(input).toBeEnabled();
  await input.setInputFiles(fixture);
  await expect(status).toHaveText("loaded");

  await input.setInputFiles({
    name: "fault.elf",
    mimeType: "application/octet-stream",
    buffer: await readFile(fixture),
  });
  await expect(status).toHaveText(/^fault · .+ArrayBuffer/);
  await expect(page.getByLabel("Machine status")).toContainText("Ready");
  await expect(fileName).toHaveText("rv32ui-p-add");
  await expect(input).toBeEnabled();

  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(status).toHaveText("loaded");
  await expect(fileName).toHaveText("rv32ui-p-add");
});

test("shows a Reset fault and allows a retry", async ({ page }) => {
  await page.route("**/assets/machine.worker-*.js", async (route) => {
    const response = await route.fetch();
    // Throw once when the first Reset tries to clear board RAM.
    const faultInjection = `
      addEventListener("message", function failReset({ data }) {
        if (data.type !== "reset") return;
        removeEventListener("message", failReset);
        const fill = Uint8Array.prototype.fill;
        Uint8Array.prototype.fill = function () {
          Uint8Array.prototype.fill = fill;
          throw new Error("Device reset failed");
        };
      });
    `;
    await route.fulfill({ response, body: faultInjection + (await response.text()) });
  });

  await page.goto("./");
  const input = page.getByLabel("ELF file", { exact: true });
  const status = page.getByLabel("Execution status");
  const reset = page.getByRole("button", { name: "Reset", exact: true });
  await expect(input).toBeEnabled();
  await input.setInputFiles(fixture);
  await expect(status).toHaveText("loaded");

  await reset.click();
  await expect(status).toHaveText("fault · Device reset failed");
  await expect(page.getByLabel("Machine status")).toContainText("Ready");

  await reset.click();
  await expect(status).toHaveText("loaded");
});

test("keeps ELF loading disabled until Reset replies after a slice halts", async ({ page }) => {
  await page.route("**/assets/machine.worker-*.js", async (route) => {
    const response = await route.fetch();
    const delayReset = `
      let resetId;
      addEventListener("message", ({ data }) => {
        if (data.type === "reset") resetId = data.requestId;
      });
      const send = self.postMessage.bind(self);
      self.postMessage = (message) => {
        if (message.type === "state" && resetId !== undefined && message.requestId === resetId) {
          const { requestId, ...snapshot } = message;
          self.releaseReset = () => send(message);
          send({ ...snapshot, status: "halted", stopReason: { kind: "halt", exitCode: 0 } });
        } else {
          send(message);
        }
      };
    `;
    await route.fulfill({ response, body: delayReset + (await response.text()) });
  });

  await page.goto("./");
  const input = page.getByLabel("ELF file", { exact: true });
  const status = page.getByLabel("Execution status");
  const reset = page.getByRole("button", { name: "Reset", exact: true });
  const fileName = page.getByLabel("Loaded file");
  await expect(input).toBeEnabled();
  await input.setInputFiles(fixture);
  await expect(fileName).toHaveText("rv32ui-p-add");

  await reset.click();
  await expect(status).toHaveText("halted · exit code 0 (pass)");
  await expect(input).toBeDisabled();
  await expect(reset).toBeDisabled();
  await expect(fileName).toHaveText("rv32ui-p-add");

  const [worker] = page.workers();
  if (!worker) throw new Error("Machine Worker is missing");
  await worker.evaluate(() => Reflect.get(globalThis, "releaseReset")());
  await expect(status).toHaveText("loaded");
  await expect(input).toBeEnabled();
  await input.setInputFiles({
    name: "replacement.elf",
    mimeType: "application/octet-stream",
    buffer: await readFile(fixture),
  });
  await expect(fileName).toHaveText("replacement.elf");
});

test("pauses a running program and resets it", async ({ page }) => {
  // Derive an endless program from the recorded fixture by replacing its entry
  // instruction with jal zero,0. No generated guest binary is stored in the repo.
  const image = await readFile(fixture);
  const elf = parseElf(image);
  const segment = elf.segments.find(
    (segment) =>
      elf.entry >= segment.paddr && elf.entry + 4 <= segment.paddr + segment.fileBytes.length,
  );
  if (!segment) throw new Error("Fixture entry is not backed by a loadable segment");
  new DataView(
    segment.fileBytes.buffer,
    segment.fileBytes.byteOffset,
    segment.fileBytes.byteLength,
  ).setUint32(elf.entry - segment.paddr, 0x0000_006f, true);
  await page.goto("./");
  const input = page.getByLabel("ELF file", { exact: true });
  await expect(input).toBeEnabled();
  await input.setInputFiles({
    name: "loop.elf",
    mimeType: "application/octet-stream",
    buffer: image,
  });
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByLabel("Execution status")).toHaveText("running");
  await expect(input).toBeDisabled();
  await expect(page.getByRole("button", { name: "Step", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByLabel("Execution status")).toHaveText("paused");
  const retired = await page.locator(".instret").textContent();
  expect(Number(retired)).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await expect(page.locator(".instret")).toHaveText(String(Number(retired) + 1));
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByLabel("Execution status")).toHaveText("running");
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(page.getByLabel("Execution status")).toHaveText("loaded");
  await expect(page.locator(".instret")).toHaveText("0");
});
