import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const elfFixture = fileURLToPath(
  new URL("../../../tests/fixtures/riscv-tests/rv32ui-p-add", import.meta.url),
);
const bootTimeout = 120_000;

test("inspects the pinned Linux guest across views on one boot", async ({ page }) => {
  test.setTimeout(bootTimeout + 30_000);
  await page.goto("./");
  const inspector = page.getByRole("region", { name: "Inspector" });

  await test.step("Boot Linux to the shell", async () => {
    await page.getByRole("button", { name: "Boot Linux" }).click();
    await expect(
      page
        .getByRole("region", { name: "Linux terminal" })
        .getByRole("listitem")
        .filter({ hasText: /^benchtop-riscv:#\s*$/ }),
    ).toHaveText("benchtop-riscv:#", { timeout: bootTimeout });
  });

  // Future inspector views add steps to this test and share the booted page.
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
});
