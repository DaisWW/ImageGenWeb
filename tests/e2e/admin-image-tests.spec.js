const path = require("node:path");
const { expect, test } = require("./fixtures");

test("管理员保存题组后按题对比生图结果 @responsive", async ({ studioPage: page }, info) => {
  const errors = [];
  const root = "/api/admin/image-tests";
  const channel = {
    id: "fixture",
    label: "测评渠道",
    configured: true,
    price_rmb: "0.2500",
    capabilities: { modes: ["text2img"] },
    models: [{ id: "image-a", label: "绘图 A" }, { id: "image-b", label: "绘图 B" }],
  };
  let run;
  let finished = false;
  let releaseInitialHistory;
  const initialHistory = new Promise((resolve) => { releaseInitialHistory = resolve; });
  let startSuiteSave;
  let releaseSuiteSave;
  const suiteSaveStarted = new Promise((resolve) => { startSuiteSave = resolve; });
  const suiteSaveGate = new Promise((resolve) => { releaseSuiteSave = resolve; });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route(`**${root}`, async (route) => {
    const response = await route.fetch();
    const catalog = await response.json();
    await route.fulfill({ response, json: { ...catalog, channels: [channel] } });
  });
  await page.route(`**${root}/suites`, async (route) => {
    if (route.request().method() === "POST") {
      startSuiteSave();
      await suiteSaveGate;
    }
    await route.continue();
  });
  await page.route(`**${root}/runs*`, async (route) => {
    if (route.request().method() === "GET") {
      if (!new URL(route.request().url()).searchParams.has("offset")) {
        await initialHistory;
        await route.fulfill({ json: { runs: [], total: 0, limit: 20 } });
        return;
      }
      await route.fulfill({ json: { runs: run ? [run] : [], total: run ? 1 : 0, limit: 20 } });
      return;
    }
    const payload = route.request().postDataJSON();
    expect(payload.targets).toEqual(channel.models.map((model) => ({ channel_id: channel.id, model: model.id })));
    const { suites } = await page.request.get(root).then((response) => response.json());
    const suite = suites.find((entry) => entry.id === payload.suite_id);
    run = {
      id: "fixture-run", suite_name: suite.name, created_at: "2026-11-25T00:00:00Z",
      questions: suite.questions, total: 4, finished: 0, active: true,
      worker_ready: true, counts: { queued: 4 }, expired: 0, estimated_rmb: "1.0000",
      results: suite.questions.flatMap((question, index) => channel.models.map((model) => ({
        id: `${index}-${model.id}`, model: model.id, question_index: index,
        channel_label: channel.label, status: "queued", verdict: "",
      }))),
    };
    await route.fulfill({ status: 202, json: { run } });
  });
  await page.route((url) => url.pathname === `${root}/runs/fixture-run`, (route) => {
    if (finished && run.active) {
      run = {
        ...run, active: false, finished: 4, counts: { succeeded: 2, interrupted: 2 },
        results: run.results.map((result) => result.model === "image-a"
          ? {
              ...result, status: "succeeded", elapsed_seconds: 3.5, width: 1024, height: 1024,
              format: "png", image_url: "/fixture-image.png", thumbnail_url: "/fixture-image.png",
            }
          : { ...result, status: "interrupted", error: "渠道超时", error_code: "timeout" }),
      };
    }
    if (new URL(route.request().url()).searchParams.has("progress")) {
      const { questions, ...progress } = run;
      return route.fulfill({ json: { run: progress } });
    }
    return route.fulfill({ json: { run } });
  });
  await page.route(`**${root}/runs/fixture-run/results/*`, (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1);
    run.results.find((result) => result.id === id).verdict = route.request().postDataJSON().verdict;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route("**/fixture-image.png", (route) => route.fulfill({
    path: path.join(__dirname, "../../static/assets/favicon-64-v2.png"),
    contentType: "image/png",
  }));
  await page.goto("/admin");
  await page.getByRole("button", { name: "生图测评", exact: true }).click();
  await expect(page.locator("#imageTestEstimate")).toContainText("1 道题 · 2 张图");
  await expect(page.locator("#imageTestSuitePreview")).toContainText("鹤羽苗刀·正侧俯三视图");
  await page.getByRole("button", { name: "清空", exact: true }).click();
  await expect(page.getByRole("button", { name: "开始测试" })).toBeDisabled();
  await page.getByRole("button", { name: "全选", exact: true }).click();
  await page.getByRole("button", { name: "题库", exact: true }).click();
  await page.getByRole("button", { name: "新建题组" }).click();
  const name = `画面对比 ${info.project.name}`;
  await page.getByLabel("题组名称").fill(name);
  await page.getByLabel("题目名称").fill("材质");
  await page.getByLabel("绘图提示词").fill("一只玻璃杯");
  await page.getByRole("button", { name: "添加题目" }).click();
  await page.getByLabel("题目名称").nth(1).fill("排版");
  await page.getByLabel("绘图提示词").nth(1).fill("春日书展海报");
  await page.getByRole("button", { name: "上移题目" }).nth(1).click();
  const saveResponse = page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === `${root}/suites`,
  );
  await page.getByRole("button", { name: "保存并用于测试" }).click();
  await suiteSaveStarted;
  await expect(page.getByLabel("题组名称")).toBeDisabled();
  await expect(page.getByRole("button", { name: "新建题组" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "添加题目" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "下移题目" }).first()).toBeDisabled();
  releaseSuiteSave();
  await saveResponse;
  await expect(page.locator("#imageTestEstimate")).toContainText("2 道题 · 4 张图");
  await page.getByRole("button", { name: "开始测试" }).click();
  await expect(page.locator("#imageTestProgressLabel")).toHaveText("0 / 4 张已处理");
  const historyReply = page.waitForResponse((reply) =>
    reply.request().method() === "GET" && new URL(reply.url()).pathname === `${root}/runs`,
  );
  releaseInitialHistory();
  await historyReply;
  finished = true;
  await expect(page.locator("#imageTestProgressLabel")).toHaveText("4 / 4 张已处理");
  await expect(page.getByLabel("按题对比").locator("option").first()).toHaveText("排版");
  await page.getByLabel("按题对比").selectOption({ label: "材质" });
  await expect(page.locator("#imageTestResults > article")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "重试失败项" })).toBeVisible();
  await expect(page.getByText("渠道超时", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "查看 测评渠道 image-a 原图" }).click();
  await expect(page.locator("#imageViewerDialog")).toBeVisible();
  await page.locator("#imageViewerDialog").evaluate((dialog) => dialog.close());
  await page.getByLabel("复核标记").selectOption("pass");
  await page.getByRole("button", { name: "历史记录", exact: true }).click();
  await expect(page.locator("#imageTestHistoryRuns")).toContainText(name);
  await page.getByLabel("按题对比").selectOption({ label: "材质" });
  await expect(page.getByLabel("复核标记")).toHaveValue("pass");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize().width);
  expect(errors).toEqual([]);
});

test("测评历史只删除本页选中的已结束批次 @responsive", async ({ studioPage: page }) => {
  const root = "/api/admin/image-tests/runs";
  const deleted = [];
  let failRefresh = false;
  let runs = ["排队中", "批次甲", "批次乙", "末页甲", "末页乙"].map((name, index) => ({
    id: String(index).padStart(32, "0"), suite_name: name, created_at: "2026-11-25T00:00:00Z",
    active: index === 0, finished: index ? 1 : 0, total: 1, estimated_rmb: "0.2500",
    counts: index ? { canceled: 1 } : { queued: 1 }, questions: [], results: [],
  }));
  await page.route(`**${root}**`, (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === "DELETE") {
      const ids = route.request().postDataJSON().run_ids;
      deleted.push(ids);
      runs = runs.filter((run) => !ids.includes(run.id));
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname !== root) {
      const run = runs.find((row) => url.pathname === `${root}/${row.id}`);
      return route.fulfill({ json: { run } });
    }
    if (failRefresh) return route.fulfill({ status: 503, json: { error: "刷新失败" } });
    const offset = Number(url.searchParams.get("offset"));
    return route.fulfill({ json: { runs: runs.slice(offset, offset + 3), total: runs.length, limit: 3 } });
  });
  await page.goto("/admin");
  await page.getByRole("button", { name: "生图测评", exact: true }).click();
  await page.getByRole("button", { name: "历史记录", exact: true }).click();
  const list = page.getByRole("complementary", { name: "测评批次" });
  const all = list.getByLabel("全选本页");
  const remove = list.getByRole("button", { name: "删除所选" });
  const active = list.getByLabel("选择批次 排队中");
  await expect(active).toBeDisabled();
  await expect(remove).toBeDisabled();
  await list.getByLabel("选择批次 批次甲").check();
  await list.getByRole("button", { name: "批次乙" }).click();
  await expect(page.locator("#imageTestRunTitle")).toHaveText("批次乙");
  await expect(all).toHaveJSProperty("indeterminate", true);
  await all.check();
  await expect(active).not.toBeChecked();
  await expect(remove).toHaveText("删除所选 (2)");
  page.once("dialog", (dialog) => dialog.dismiss());
  await remove.click();
  expect(deleted).toHaveLength(0);
  await list.getByLabel("下一页批次").click();
  await expect(list).toContainText("末页甲");
  await expect(remove).toBeDisabled();
  await all.check();
  const lastPage = runs.slice(3).map((run) => run.id);
  page.once("dialog", (dialog) => dialog.accept());
  await remove.click();
  await expect(list).toContainText("共 3 批");
  await expect(list.getByLabel("上一页批次")).toBeDisabled();
  await expect(page.locator("#imageTestRunTitle")).toHaveText("排队中");
  expect(deleted).toEqual([lastPage]);
  expect(await list.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(await list.evaluate((el) => el.clientWidth));
  await list.getByLabel("选择批次 批次甲").check();
  await list.getByRole("button", { name: "批次甲" }).click();
  await expect(page.locator("#imageTestRunTitle")).toHaveText("批次甲");
  failRefresh = true;
  page.once("dialog", (dialog) => dialog.accept());
  await remove.click();
  await expect(page.locator("#imageTestError")).toHaveText("刷新失败");
  await expect(list).not.toContainText("批次甲");
  await expect(list).toContainText("批次乙");
  await expect(remove).toBeDisabled();
  await expect(page.locator("#imageTestRun")).toBeHidden();
});

test("同名题组可以区分并单独删除 @responsive", async ({ studioPage: page }, info) => {
  const root = "/api/admin/image-tests";
  await page.goto("/admin");
  const headers = { "X-CSRFToken": await page.locator('meta[name="csrf-token"]').getAttribute("content") };
  const { suites: [builtin] } = await page.request.get(root).then((response) => response.json());
  const custom = [];
  for (const title of ["同名题组甲", "同名题组乙"]) {
    const response = await page.request.post(`${root}/suites`, {
      headers,
      data: { name: builtin.name, questions: [{ title, prompt: title }] },
    });
    expect(response.status()).toBe(201);
    custom.push((await response.json()).suite);
  }
  const [first, second] = custom;
  const label = (suite) => `${suite.name}（1 题 · ${suite.id.slice(-8)}）`;
  const builtinLabel = `${builtin.name}（内置）`;

  await page.getByRole("button", { name: "生图测评", exact: true }).click();
  const workbench = page.getByLabel("测试题组");
  const editor = page.getByLabel("已保存题组");
  const deleteButton = page.getByRole("button", { name: "删除题组" });
  const nameField = page.getByLabel("题组名称");
  await expect(workbench.locator("option:checked")).toHaveText(builtinLabel);
  await workbench.selectOption({ label: label(first) });
  await expect(page.locator("#imageTestSuitePreview")).toContainText("同名题组甲");
  await page.getByRole("button", { name: "管理题组" }).click();
  await expect(editor).toHaveValue(first.id);
  await expect(deleteButton).toBeEnabled();

  await editor.selectOption({ label: builtinLabel });
  await expect(deleteButton).toBeDisabled();
  await expect(page.getByText("内置题组不能删除", { exact: false })).toBeVisible();
  await expect(nameField).toBeDisabled();
  await page.getByRole("button", { name: "复制题组" }).click();
  await expect(editor).toHaveValue("");
  await expect(editor.locator('option[value=""]')).toHaveJSProperty("hidden", true);
  await expect(editor.locator('option[value=""]')).toHaveJSProperty("disabled", true);
  await expect(deleteButton).toBeDisabled();
  await expect(nameField).toHaveValue(`${builtin.name} · 副本`);
  const copyName = `题组副本 ${info.project.name}`;
  await nameField.fill(copyName);
  await page.getByRole("button", { name: "保存题组", exact: true }).click();
  await expect(editor.locator("option:checked")).toHaveText(copyName);
  await page.getByRole("button", { name: "测试工作台", exact: true }).click();
  await expect(workbench).toHaveValue(first.id);

  await page.getByRole("button", { name: "题库", exact: true }).click();
  await editor.selectOption({ label: label(first) });
  let confirmation;
  page.once("dialog", async (dialog) => {
    confirmation = dialog.message();
    await dialog.accept();
  });
  await deleteButton.click();
  await expect(editor.locator(`option[value="${first.id}"]`)).toHaveCount(0);
  expect(confirmation).toContain(label(first));
  await expect(editor.locator(`option[value="${second.id}"]`)).toHaveText(label(second));
  await expect(deleteButton).toBeEnabled();
  await page.getByRole("button", { name: "测试工作台", exact: true }).click();
  await expect(workbench).toHaveValue(builtin.id);
  await expect(workbench.locator(`option[value="${first.id}"]`)).toHaveCount(0);
  await expect(await page.request.delete(`${root}/suites/${second.id}`, {
    headers,
    data: { revision: second.revision },
  })).toBeOK();
});
