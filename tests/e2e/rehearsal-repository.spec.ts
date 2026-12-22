import { expect, test } from "@playwright/test";
import { openDatabase } from "../../src/core/storage/db";
import { scratchDir } from "../helpers/scratchDirs";
import { seedRepo } from "./githubStub";
import { launchApp } from "./launch";
import { heroShot } from "./pictures";
import { seedHostedOrigins, seedProject } from "./projectSeed";
import { projectLine, projectSettings } from "./projects";
import { readSavedData } from "./savedData";
import { pressKey } from "./windowKeys";

// The approved project-setting choice: one repository's rehearsal destination starts
// unset, survives reopening Settings when saved, and can be revoked from the keyboard.
test("a rehearsal repository is initially unset, saved, and cleared from project settings", async () => {
  test.setTimeout(120_000);
  const userDataDir = scratchDir("infinitary-rehearsal-repository-");
  const { repoDir } = seedRepo(userDataDir);
  const repoId = "repo-meterlab";
  const db = openDatabase(userDataDir);
  seedProject(db, {
    id: repoId,
    path: repoDir,
    name: "meterlab",
    setupKind: "clone",
    origin: "https://github.com/o/meterlab.git",
    runsOn: null,
    delivery: "direct-pr",
    rigor: "quick",
  });
  seedHostedOrigins(db, userDataDir);
  db.close();
  const launched = await launchApp({ withMockProvider: true, userDataDir });
  try {
    const { page, app } = launched;
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1100, 900);
    });
    const saved = () =>
      readSavedData(userDataDir, (savedDb) => {
        const row = savedDb
          .prepare("SELECT rehearsal_repository FROM repos WHERE id = ?")
          .get(repoId) as {
          rehearsal_repository: string | null;
        };
        return row.rehearsal_repository;
      });
    const settings = page.getByRole("button", { name: "Settings", exact: true });
    await settings.click();
    await page.getByRole("tab", { name: "Projects", exact: true }).click();
    await pressKey(projectLine(page, repoId).getByRole("button"), "Enter");
    const view = projectSettings(page, repoId);
    const field = view.getByRole("textbox", { name: "Rehearsal repository" });
    await expect(field).toHaveValue("");
    expect(await saved()).toBeNull();

    if (test.info().repeatEachIndex === 0 && process.env.INFINITARY_TASK_EVIDENCE_DIR) {
      const label = (name: string) =>
        page.locator("[data-project-group-label]").filter({ hasText: name });
      const policyRow = (title: string) =>
        view
          .getByText(title, { exact: true })
          .locator("xpath=ancestor::div[contains(@style,'border-top')][1]");
      await heroShot(app, page, {
        region: policyRow("Rehearsal repository"),
        anchors: [
          label("Repositories"),
          label("Changes"),
          policyRow("Working branch"),
          policyRow("Where changes go"),
          policyRow("Require pull request checks"),
          policyRow("Ask before merging"),
          policyRow("Rigor"),
        ],
        name: "rehearsal-writes-skip-second-card",
        ready: async () => label("Repositories").scrollIntoViewIfNeeded(),
      });
    }

    const repository = "o/meterlab-check-rehearsal";
    await field.fill(repository);
    await pressKey(field, "Enter");
    await expect.poll(saved).toBe(repository);
    await page.getByRole("tab", { name: "General", exact: true }).click();
    await page.getByRole("tab", { name: "Projects", exact: true }).click();
    if (!(await field.isVisible()))
      await pressKey(projectLine(page, repoId).getByRole("button"), "Enter");
    await expect(field).toHaveValue(repository);

    await field.fill("https://github.com/o/meterlab");
    await pressKey(field, "Enter");
    await expect(view.getByRole("alert")).toContainText("owner/repository");
    expect(await saved()).toBe(repository);
    await field.fill("");
    await pressKey(field, "Enter");
    await expect.poll(saved).toBeNull();
  } finally {
    await launched.close();
  }
});
