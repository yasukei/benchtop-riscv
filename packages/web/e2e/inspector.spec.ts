import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const elfFixture = fileURLToPath(
  new URL("../../../tests/fixtures/riscv-tests/rv32ui-p-add", import.meta.url),
);
const bootTimeout = 120_000;

test("inspects the pinned Linux guest across views on one boot", async ({ page }) => {
  test.setTimeout(bootTimeout + 30_000);
  const symbolRequests: string[] = [];
  page.on("request", (request) => {
    const name = new URL(request.url()).pathname.split("/").at(-1);
    if (name?.endsWith(".sym.gz")) symbolRequests.push(name);
  });
  await page.goto("./");
  const inspector = page.getByRole("region", { name: "Inspector" });
  const terminal = page.getByRole("region", { name: "Linux terminal" });
  const input = terminal.getByRole("textbox");
  const timeline = inspector.getByRole("list", { name: "Timeline entries" });
  const entries = timeline.getByRole("listitem");
  const userCalls = entries.filter({
    has: page.getByText("Environment call from U-mode", { exact: true }),
  });

  async function echo(word: string) {
    await input.pressSequentially(`echo ${word}`);
    await input.press("Enter");
    await expect(
      terminal.getByRole("listitem").filter({ hasText: new RegExp(`^${word}$`) }),
    ).toBeVisible();
  }

  await test.step("Start a profile before booting", async () => {
    await inspector.getByRole("button", { name: "Start profile" }).click();
    await expect(inspector.getByRole("button", { name: "Stop profile" })).toBeEnabled();
    expect(symbolRequests).toEqual([]);
  });

  await test.step("Boot Linux to the shell", async () => {
    await page.getByRole("button", { name: "Boot Linux" }).click();
    await expect(
      terminal.getByRole("listitem").filter({ hasText: /^benchtop-riscv:#\s*$/ }),
    ).toHaveText("benchtop-riscv:#", { timeout: bootTimeout });
  });

  await test.step("Open the profile and see hot kernel functions", async () => {
    await inspector.getByRole("button", { name: "Stop profile" }).click();
    await expect(inspector.getByRole("button", { name: "Start profile" })).toBeEnabled();
    expect(symbolRequests).toEqual([]);
    await inspector.getByText("Kernel profile", { exact: true }).click();
    const profile = inspector.getByRole("table", { name: "Kernel profile samples" });
    const kernel = profile.getByRole("rowgroup").filter({
      has: page.getByRole("rowheader", { name: "Linux kernel", exact: true }),
    });
    await expect(kernel.getByRole("row").nth(1)).toBeVisible();
    await expect(kernel.getByRole("rowheader", { name: "__memset", exact: true })).toBeVisible();
    expect(symbolRequests.sort()).toEqual(["fw_dynamic.sym.gz", "vmlinux.sym.gz"]);

    await inspector.getByText("Kernel profile", { exact: true }).click();
    await inspector.getByText("Kernel profile", { exact: true }).click();
    await expect(profile).toBeVisible();
    expect(symbolRequests).toHaveLength(2);
    await inspector.getByRole("button", { name: "Clear profile" }).click();
    await expect(inspector.getByText("No samples recorded.")).toBeVisible();
    await expect(profile).toHaveCount(0);
    await inspector.getByText("Kernel profile", { exact: true }).click();
  });

  await test.step("Follow a key from the UART through Linux’s interrupt handler", async () => {
    const devices = inspector
      .locator("details")
      .filter({
        has: page.getByText("Devices and interrupts", { exact: true }),
      })
      .first();
    await devices.getByText("Devices and interrupts", { exact: true }).click();
    await expect(
      devices.getByText("Press a key in the Linux terminal to record an interrupt."),
    ).toBeVisible();
    const chain = devices.getByRole("list", { name: "UART receive chain" });
    await expect(chain).toHaveCount(0);
    await input.press("x");
    await expect(chain.getByRole("listitem")).toHaveText([
      /UART interrupt line rises/,
      /PLIC asserts SEIP/,
      /External interrupt traps into S-mode/,
      /S-mode PLIC claim/,
      /UART data read \(RBR\) 0x78/,
      /S-mode PLIC complete/,
    ]);
    const timer = devices.getByRole("term").filter({ hasText: /^mtimecmp$/ });
    await expect(timer.locator("..").getByRole("definition")).toHaveText(/^\d+$/);
    await devices.getByText(/UART accesses/).click();
    await expect(devices.getByRole("table", { name: "UART MMIO accesses" })).toBeVisible();
    await input.press("Backspace");
    await devices.getByText("Devices and interrupts", { exact: true }).click();
  });

  await test.step("Show the current privilege and its guest layer together", async () => {
    await expect
      .poll(async () =>
        (await inspector.locator("dl strong").allTextContents()).slice(0, 2).join(" / "),
      )
      .toMatch(/^(S-mode \/ Linux kernel|U-mode \/ User program)$/);
    const satp = inspector.getByRole("row").filter({
      has: page.getByRole("rowheader", { name: "satp", exact: true }),
    });
    await expect(satp.getByRole("code")).toHaveText(/^0x[0-9a-f]{8}$/);
    await expect(satp).toContainText("Sv32");
  });

  await test.step("Walk the current PC through Linux’s page tables", async () => {
    const run = page.getByRole("button", { name: "Run", exact: true });
    const privilege = inspector
      .getByText("Privilege mode", { exact: true })
      .locator("..")
      .getByRole("strong");
    // A timer interrupt can enter M-mode between requesting a pause and the Worker stopping.
    await expect
      .poll(
        async () => {
          if (await run.isEnabled()) {
            await run.click();
            await expect(privilege).toHaveText(/^[SU]-mode$/);
          }
          await page.getByRole("button", { name: "Pause", exact: true }).click();
          await expect(page.getByLabel("Execution status")).toHaveText("paused");
          return privilege.innerText();
        },
        { timeout: 10_000 },
      )
      .toMatch(/^[SU]-mode$/);
    const pc = await page.getByRole("row", { name: /^pc / }).getByRole("code").innerText();
    const summary = inspector.getByText("Sv32 address translation", { exact: true });
    await summary.click();
    const walk = inspector.getByRole("list", { name: "Translation steps" });
    await expect(inspector.getByLabel("Virtual address", { exact: true })).toHaveAttribute(
      "placeholder",
      pc,
    );
    await expect(inspector.getByText(`Instruction fetch at ${pc}`, { exact: false })).toBeVisible();
    await expect(inspector.getByText("VPN[1]", { exact: true })).toBeVisible();
    await expect(walk.getByRole("listitem").first()).toContainText("Level 1 page-table entry");
    const result = walk.locator(":scope > li").last();
    await expect(result).toContainText(/Physical address 0x[0-9a-f]{8}/);
    await expect(result).toContainText(/4 KiB page|4 MiB megapage/);
    if ((await result.textContent())?.includes("4 KiB page")) {
      await expect(walk.locator(":scope > li").nth(1)).toContainText("Level 0 page-table entry");
    }
    await summary.click();
    await run.click();
    await expect(page.getByLabel("Execution status")).toHaveText("running");
  });

  await test.step("Find a command's user trap and return after opening the timeline", async () => {
    const before = BigInt(
      await inspector
        .getByText("Instruction attempts", { exact: true })
        .locator("..")
        .getByRole("code")
        .innerText(),
    );
    await echo("timeline-ready");
    await inspector.getByText("Trap and interrupt timeline", { exact: true }).click();
    await inspector.getByLabel("Privilege before or after").selectOption({ label: "U-mode" });
    await expect
      .poll(async () => {
        const rows = await entries.allTextContents();
        const trap = rows.findIndex((row) => {
          const attempt = row.match(/(\d+) attempts/)?.[1];
          return (
            attempt !== undefined &&
            BigInt(attempt) >= before &&
            row.includes("Environment call from U-mode") &&
            row.includes("U-mode → S-mode")
          );
        });
        return (
          trap !== -1 && rows.slice(trap + 1).some((row) => /^sret.*S-mode → U-mode/.test(row))
        );
      })
      .toBe(true);
    await expect(userCalls.last()).toContainText(/attempts · \d+\.\d{8} s/);
    await expect
      .poll(() =>
        timeline.evaluate((list) => list.scrollHeight - list.clientHeight - list.scrollTop),
      )
      .toBeLessThanOrEqual(2);
    await expect
      .poll(() =>
        userCalls.last().evaluate((row) => {
          const list = row.parentElement!.getBoundingClientRect();
          const { top, bottom } = row.getBoundingClientRect();
          return top < list.bottom && bottom > list.top;
        }),
      )
      .toBe(true);
  });

  await test.step("Inspect a Linux timer request in the SBI call log", async () => {
    await inspector.getByText("SBI call log", { exact: true }).click();
    const calls = inspector.getByRole("list", { name: "SBI calls" });
    const timer = calls
      .getByRole("listitem")
      .filter({
        has: page.getByText("set_timer", { exact: true }),
        hasText: "SBI_SUCCESS",
      })
      .first();
    await expect(timer).toBeVisible();
    await expect(timer).toContainText("Timer (TIME)");
    await expect(timer).toContainText(/stime_value \(ticks\) \d+/);
    await expect(timer).toContainText(/\d+ attempts · \d+\.\d{8} s/);

    await inspector.getByRole("button", { name: "Older calls" }).click();
    const olderCalls = await calls.getByRole("listitem").allTextContents();
    expect(olderCalls.length).toBeGreaterThan(0);
    await echo("sbi-history");
    expect(await calls.getByRole("listitem").allTextContents()).toEqual(olderCalls);
    await inspector.getByRole("button", { name: "Newer calls" }).click();
    await expect(timer).toBeVisible();

    await inspector.getByText("SBI call log", { exact: true }).click();
  });

  await test.step("Read the system calls from listing the root directory", async () => {
    await input.pressSequentially("ls /");
    await input.press("Enter");
    await expect(
      terminal.getByRole("listitem").filter({ hasText: /^[\w .-]*\bproc\b[\w .-]*$/ }),
    ).toBeVisible();

    await inspector.getByText("System call log", { exact: true }).click();
    const calls = inspector.getByRole("table", { name: "System calls", exact: true });
    const directoryRead = calls.getByRole("row").filter({
      has: page.getByText("getdents64", { exact: true }),
    });
    await expect(directoryRead.first()).toContainText("Read directory entries.");
    await expect(directoryRead.first()).toContainText(/\d+\.\d{8} s/);
    await expect(directoryRead.first().getByRole("cell").nth(1)).toHaveText(/^0x[0-9a-f]{8}$/);
    const brkCalls = calls.getByRole("row").filter({ has: page.getByText("brk", { exact: true }) });
    await expect(brkCalls.first().getByRole("cell").last()).toHaveText(/^0x[0-7][0-9a-f]{7}$/);
    // The pinned BusyBox lists directory names through writev on stdout.
    const terminalWrite = calls.getByRole("row").filter({
      has: page.getByText("writev", { exact: true }),
      hasText: /fd=1, iov="[^"]*\bproc\b/,
    });
    await expect(terminalWrite.first()).toBeVisible();
    const invocation = terminalWrite.first().getByRole("cell").nth(2).getByRole("code");
    await expect.poll(() => invocation.innerText()).toMatch(/iov="[^"]* {2,}[^"]*\bproc\b/);
    await inspector.getByText("System call log", { exact: true }).click();
  });

  await test.step("Freeze the timeline while the guest runs another command", async () => {
    await inspector.getByLabel("Event kind").selectOption({ label: "Exception" });
    await inspector.getByRole("button", { name: "Pause timeline" }).click();
    const frozen = await entries.allTextContents();
    expect(frozen.length).toBeGreaterThan(0);
    await echo("timeline-paused");
    await expect(page.getByLabel("Execution status")).toHaveText("running");
    const resume = inspector.getByRole("button", { name: "Resume timeline" });
    await expect(resume).toBeVisible();
    expect(await entries.allTextContents()).toEqual(frozen);
    await resume.click();
    await expect.poll(() => entries.allTextContents()).not.toEqual(frozen);
  });
});

test("inspects machine mode on the bare-metal board", async ({ page }) => {
  await page.goto("./");
  const inspector = page.getByRole("region", { name: "Inspector" });
  await expect(inspector).toContainText("Load an ELF or boot Linux to inspect the CPU.");
  const input = page.getByLabel("ELF file", { exact: true });
  await expect(input).toBeEnabled();
  await input.setInputFiles(elfFixture);
  await expect(inspector.getByText("M-mode", { exact: true })).toBeVisible();
  await expect(inspector.getByText("Software layer", { exact: true })).toHaveCount(0);
  await expect(inspector.getByRole("rowheader")).toHaveCount(14);

  await inspector.getByText("Devices and interrupts", { exact: true }).click();
  const map = inspector.getByRole("list", { name: "Device address map" });
  await expect(map).toContainText("CLINT");
  await expect(map).toContainText("HTIF");
  await expect(map).toContainText("tohost");
  await expect(map).not.toContainText("PLIC");
  await inspector.getByText("Devices and interrupts", { exact: true }).click();

  const translation = inspector.getByText("Sv32 address translation", { exact: true });
  await translation.click();
  const steps = inspector.getByRole("list", { name: "Translation steps" });
  await expect(steps.getByRole("listitem")).toHaveCount(1);
  await expect(steps).toContainText("satp selects Bare mode");
  await inspector.getByLabel("Virtual address", { exact: true }).fill("0x1234");
  await inspector.getByRole("combobox", { name: "Access type", exact: true }).selectOption("store");
  await inspector.getByRole("button", { name: "Walk address" }).click();
  await expect(steps).toContainText("Physical address 0x00001234");
  await translation.click();

  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByLabel("Execution status")).toHaveText("halted · exit code 0 (pass)");
  await inspector.getByText("Trap and interrupt timeline", { exact: true }).click();
  await inspector.getByLabel("Event kind").selectOption({ label: "Address-space switch" });
  const entries = inspector.getByRole("list", { name: "Timeline entries" }).getByRole("listitem");
  await expect(entries.first()).toContainText("satp write");
  await expect(entries.first()).toContainText("M-mode → M-mode");
  await expect(entries.first()).toContainText(/\d+ attempts/);
  await expect(entries.first()).not.toContainText(/\d+\.\d+ s/);
  await expect(entries.first()).toContainText("0x00000000 → 0x00000000");
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(inspector.getByText("No events recorded.")).toBeVisible();
});
