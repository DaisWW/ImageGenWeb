const path = require("node:path");
const {
  closeGenerationComposer,
  createWorkspace,
  deleteWorkspace,
  expect,
  loginAsAdmin,
  mockConfiguredImageChannel,
  rectanglesOverlap,
  test,
  uploadLibraryImage,
} = require("./fixtures");

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("generation strategy policy owns availability and count limits", async ({
  studioPage: page,
}) => {
  const result = await page.evaluate(() => {
    const Policy = window.ImageGenStudio.GenerationStrategyPolicy;
    const policy = new Policy(20);
    const restricted = new Policy(1);
    return {
      sample: [policy.normalizeCount("sample", 0), policy.normalizeCount("sample", 99)],
      explore: [policy.normalizeCount("explore", 1), policy.normalizeCount("explore", 99)],
      restrictedExplore: restricted.resolveStrategy("explore", {}),
      restrictedRange: restricted.countRange("explore"),
    };
  });

  expect(result).toEqual({
    sample: [1, 20],
    explore: [2, 4],
    restrictedExplore: "sample",
    restrictedRange: { minimum: 1, maximum: 1 },
  });
});

test("stale chat progress cannot replace the active operation", async ({
  studioPage: page,
}) => {
  const result = await page.evaluate(() => {
    const operation = {
      local: true,
      operation_id: "new-operation",
      message_id: "same-message",
      stage: "output",
      controller: new AbortController(),
    };
    const state = Object.assign(
      Object.create(window.ImageGenStudio.StudioApp.prototype),
      {
        chatOperations: new Map([[
          "workspace",
          new Map([[operation.operation_id, operation]]),
        ]]),
        chatPreviews: new Map(),
        canceledChatOperationIds: new Map(),
        startChatPreviewStream: () => {},
        stopChatPreviewStream: () => {},
      },
    );
    const changed = state.syncServerChatOperation("workspace", {
        busy: true,
        operation_id: "old-operation",
        message_id: "same-message",
        stage: "reasoning",
      });
    const active = state.chatOperations.get("workspace").get("new-operation");
    return {
      changed,
      stage: active.stage,
      operationId: active.operation_id,
    };
  });

  expect(result).toEqual({
    changed: false,
    stage: "output",
    operationId: "new-operation",
  });
});

test("new workspace names use the next available number", async ({ studioPage: page }) => {
  await createWorkspace(page, "工作站 1");

  await page.locator("#newWorkspaceButton").click();
  await expect(page.locator("#workspaceNameInput")).toHaveValue("工作站 2");
  await page.getByRole("button", { name: "取消" }).click();

  await deleteWorkspace(page, "工作站 1");
});

test("history back restores workspaces created in a newer page entry", async ({
  studioPage: page,
}) => {
  await page.goto("/");
  const name = `E2E-History-${Date.now()}`;
  await createWorkspace(page, name);

  await page.goBack();

  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator("#workspaceList")).toContainText(name);
  await deleteWorkspace(page, name);
});

test("deleting the last workspace leaves the workspace list empty", {
  tag: "@responsive",
}, async ({ page }) => {
  await loginAsAdmin(page);
  const username = `e2e-empty-${Date.now()}`;
  const password = "E2eEmptyPass123!";
  await page.evaluate(async ({ username: name, password: secret }) => {
    await window.ImageGen.api("/api/admin/users", {
      method: "POST",
      body: { username: name, password: secret },
    });
  }, { username, password });
  await page.getByRole("button", { name: "退出登录" }).click();
  await page.getByLabel("用户名").fill(username);
  await page.getByLabel("密码").fill(password);
  await page.getByRole("button", { name: "进入工作台" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator("#workspaceList .workspace-item").first()).toBeVisible();

  const workspaceNames = await page.locator("#workspaceList .workspace-copy strong").allTextContents();
  expect(workspaceNames.length).toBeGreaterThan(0);
  for (const name of workspaceNames) await deleteWorkspace(page, name);

  await expect(page.locator("#workspaceList .workspace-item")).toHaveCount(0);
  await expect(page.locator("#workspaceCount")).toHaveText(/^0 \/ /);
  await expect(page.locator("#workspaceTitle")).toHaveText("暂无工作站");
  await expect(page.locator("#chatForm")).toBeHidden();
  await expect(page.locator("#chatInput")).toBeDisabled();

  await page.reload();
  await expect(page.locator("#workspaceList .workspace-item")).toHaveCount(0);
  await expect(page.locator("#workspaceTitle")).toHaveText("暂无工作站");

  await createWorkspace(page, "重新开始");
  await expect(page.locator("#workspaceList .workspace-item")).toHaveCount(1);
  await expect(page.locator("#chatInput")).toBeEnabled();
});

test("new workspace is interactive while history is delayed", async ({ studioPage: page }) => {
  await expect(page.locator("#chatInput")).toBeEditable();
  await page.evaluate(() => {
    window.__workspaceLockTransitions = 0;
    window.__workspaceLockObserver = new MutationObserver((records) => {
      window.__workspaceLockTransitions += records.filter((record) => (
        record.attributeName === "disabled" && record.oldValue === null
      )).length;
    });
    window.__workspaceLockObserver.observe(document.getElementById("chatInput"), {
      attributes: true,
      attributeFilter: ["disabled"],
      attributeOldValue: true,
    });
  });

  const loads = deferred();
  await page.route("**/api/workspaces/*/messages?*", async (route) => {
    await loads.promise;
    await route.continue();
  });

  const name = `E2E-Immediate-${Date.now()}`;
  try {
    await createWorkspace(page, name);
    await expect(page.locator("#chatInput")).toBeEditable({ timeout: 1000 });
    expect(await page.evaluate(() => {
      window.__workspaceLockObserver.disconnect();
      return window.__workspaceLockTransitions;
    })).toBe(0);
  } finally {
    loads.resolve();
  }

  await deleteWorkspace(page, name);
});

test("workspace switching does not wait for a pending settings save", {
  tag: "@responsive",
}, async ({
  studioPage: page,
}) => {
  const initial = page.locator("#workspaceList .workspace-item.active");
  const initialId = await initial.getAttribute("data-workspace-id");
  const initialName = await initial.locator(".workspace-copy strong").textContent();
  const name = `E2E-Switch-Save-${Date.now()}`;
  await createWorkspace(page, name);
  const createdId = await page.locator("#workspaceList .workspace-item.active")
    .getAttribute("data-workspace-id");
  const firstSave = deferred();
  const savedSettings = [];

  await page.route(`**/api/workspaces/${createdId}`, async (route) => {
    if (route.request().method() !== "PATCH") {
      await route.continue();
      return;
    }
    const settings = route.request().postDataJSON().settings;
    savedSettings.push(settings);
    if (savedSettings.length === 1) await firstSave.promise;
    await route.fulfill({
      json: { workspace: { settings } },
    });
  });

  await page.locator("#translatePrompt").check();
  try {
    await page.locator(`[data-workspace-id="${initialId}"] [data-select-workspace]`).click();
    await expect.poll(() => savedSettings.length).toBe(1);
    await expect(page.locator("#workspaceTitle")).toHaveText(initialName, { timeout: 1000 });
    await expect(page.locator("#chatInput")).toBeEditable({ timeout: 1000 });
    await page.locator(`[data-workspace-id="${createdId}"] [data-select-workspace]`).click();
    await expect(page.locator("#workspaceTitle")).toHaveText(name, { timeout: 1000 });
    await expect(page.locator("#chatInput")).toBeEditable({ timeout: 1000 });
    await expect(page.locator("#translatePrompt")).toBeChecked();

    await page.locator("#translatePrompt").uncheck();
    await page.waitForTimeout(700);
    expect(savedSettings).toHaveLength(1);
    firstSave.resolve();
    await expect.poll(() => savedSettings.length).toBe(2);
    expect(savedSettings.map((settings) => settings.translate_prompt)).toEqual([true, false]);
    await expect(page.locator("#saveState")).toHaveText("参数已保存");
  } finally {
    firstSave.resolve();
  }

  await deleteWorkspace(page, name);
});

test("switching workspaces stays interactive and pending chat remains cancelable", async ({
  studioPage: page,
}) => {
  const initial = page.locator("#workspaceList .workspace-item.active");
  const initialId = await initial.getAttribute("data-workspace-id");
  const initialName = await initial.locator(".workspace-copy strong").textContent();
  const name = `E2E-Switch-Delayed-${Date.now()}`;
  await createWorkspace(page, name);
  const createdId = await page.locator("#workspaceList .workspace-item.active")
    .getAttribute("data-workspace-id");
  const operationId = "b".repeat(32);
  const loads = deferred();
  let canceled = false;
  await page.route(`**/api/workspaces/${initialId}/messages?*`, async (route) => {
    await loads.promise;
    await route.fulfill({
      json: {
        messages: [],
        total: 0,
        has_more: false,
        context: null,
        conversation_operation: canceled
          ? { busy: false }
          : {
            busy: true,
            kind: "reply",
            label: "正在确认需求并整理最终提示词",
            stage: "output",
            stage_label: "模型正在输出",
            elapsed_seconds: 12.4,
            first_output_seconds: 4.2,
            output_characters: 128,
            request_body_bytes: 3 * 1024 * 1024,
            operation_id: operationId,
            started_at: new Date().toISOString(),
          },
      },
    });
  });
  await page.route(
    `**/api/workspaces/${initialId}/operations/${operationId}/cancel`,
    async (route) => {
      canceled = true;
      await route.fulfill({ json: { ok: true } });
    },
  );

  try {
    await page.locator(`[data-workspace-id="${initialId}"] [data-select-workspace]`).click();
    await expect(page.locator("#workspaceTitle")).toHaveText(initialName);
    await expect(page.locator("#chatInput")).toBeEditable({ timeout: 1000 });
  } finally {
    loads.resolve();
  }

  await expect(page.locator(".message-row.assistant.pending")).toContainText(
    "模型正在输出",
  );
  await expect(page.locator(".message-row.assistant.pending")).toContainText("已耗时 12 秒");
  await expect(page.locator(".message-row.assistant.pending")).toContainText("首输出 4.2 秒");
  await expect(page.locator(".message-row.assistant.pending")).toContainText("已输出 128 字");
  await expect(page.locator(".message-row.assistant.pending")).toContainText("请求 3.0 MiB");
  const cancelRequest = page.waitForResponse((response) => (
    response.request().method() === "POST"
      && new URL(response.url()).pathname
        === `/api/workspaces/${initialId}/operations/${operationId}/cancel`
  ));
  await page.locator(".message-row.assistant.pending [data-cancel-chat]").click();
  await cancelRequest;
  await expect(page.locator("#chatInput")).toBeEditable();

  await page.locator(`[data-workspace-id="${createdId}"] [data-select-workspace]`).click();
  await deleteWorkspace(page, name);
});

test("switching to a known active workspace keeps chat editable while history loads", async ({
  studioPage: page,
}) => {
  const initial = page.locator("#workspaceList .workspace-item.active");
  const initialId = await initial.getAttribute("data-workspace-id");
  const name = `E2E-Switch-Active-${Date.now()}`;
  await createWorkspace(page, name);
  const createdId = await page.locator("#workspaceList .workspace-item.active")
    .getAttribute("data-workspace-id");
  const history = deferred();
  const activeJob = {
    id: "e2e-known-active-job",
    workspace_id: initialId,
    status: "running",
    progress_percent: 35,
    estimated_end_at: null,
  };

  await page.route("**/api/generations/active", async (route) => {
    await route.fulfill({ json: { jobs: [activeJob] } });
  });
  await page.route("**/api/generations?*", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("workspace_id") === initialId) {
      await history.promise;
      await route.fulfill({ json: { jobs: [], queue_total: 0 } });
      return;
    }
    await route.continue();
  });

  try {
    await page.reload();
    const target = page.locator(`[data-workspace-id="${initialId}"]`);
    await expect(target.locator(".workspace-meta")).toContainText("生成中 35%");
    await target.locator("[data-select-workspace]").click();
    await expect(page.locator("#chatInput")).toBeEditable({ timeout: 1000 });
  } finally {
    history.resolve();
  }

  await page.locator(`[data-workspace-id="${createdId}"] [data-select-workspace]`).click();
  await deleteWorkspace(page, name);
});

test("direct generation bypasses AI conversation", { tag: "@responsive" }, async ({
  studioPage: page,
}) => {
  await mockConfiguredImageChannel(page);
  await page.route("**/api/chat-models", (route) => route.fulfill({
    json: { version: "e2e-no-chat-models", models: [] },
  }));
  const workspaceId = await page.locator("#workspaceList .workspace-item.active")
    .getAttribute("data-workspace-id");
  await page.evaluate(async ({ id, draftId }) => {
    await window.ImageGen.api("/api/workspaces/" + id, {
      method: "PATCH",
      body: { settings: { prompt_draft_id: draftId } },
    });
  }, { id: workspaceId, draftId: "d".repeat(32) });
  await page.reload();

  let aiRequests = 0;
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (request.method() === "POST"
      && (pathname.includes("/messages") || pathname.includes("/prompt-drafts"))) {
      aiRequests += 1;
    }
  });
  await page.route("**/api/generations", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({ status: 409, json: { error: "E2E 已接收直接生成请求" } });
      return;
    }
    await route.continue();
  });

  await expect(page.locator("#chatSendButton")).toBeDisabled();
  await expect(page.locator("#directGenerationButton")).toBeVisible();
  await expect(page.locator("#directGenerationButton")).toBeEnabled();
  await page.locator("#chatInput").fill("一张雨夜霓虹街道的电影感照片");
  const settingsSaved = page.waitForResponse((response) => (
    response.request().method() === "PATCH"
      && new URL(response.url()).pathname === "/api/workspaces/" + workspaceId
  ));
  await page.locator("#directGenerationButton").click();

  await expect(page.locator("#generationForm")).toBeVisible();
  await expect(page.locator("#modeSwitch")).toHaveCount(0);
  await expect(page.locator("#referenceStrip")).toBeVisible();
  await expect(page.locator("#channelSelect")).toBeVisible();
  await expect(page.locator("#channelSelect option")).toHaveCount(2);
  await page.locator("#channelSelect").selectOption("lucen");
  await expect(page.locator("#channelSelect")).toHaveValue("lucen");
  await expect(page.locator("#promptInput"))
    .toHaveValue("一张雨夜霓虹街道的电影感照片");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (value) => { window.__copiedPrompt = value; } },
    });
  });
  await page.locator("#promptCopyButton").click();
  await expect(page.locator("#toastRegion .toast")).toContainText("提示词已复制");
  await expect.poll(() => page.evaluate(() => window.__copiedPrompt))
    .toBe("一张雨夜霓虹街道的电影感照片");
  await expect(page.locator("#promptReviewStatus")).toContainText("可直接编辑提示词");
  await settingsSaved;
  const savedPromptDraftId = await page.evaluate(async (id) => {
    const data = await window.ImageGen.api("/api/workspaces");
    return data.workspaces.find((workspace) => workspace.id === id).settings.prompt_draft_id;
  }, workspaceId);
  expect(savedPromptDraftId).toBe("");

  await page.reload();
  await expect(page.locator("#promptReviewStatus")).toContainText("可直接编辑提示词");
  await expect(page.locator("#generationForm")).toBeHidden();
  await page.locator("#chatInput").fill("一张雨夜霓虹街道的电影感照片");
  await page.locator("#directGenerationButton").click();
  await expect(page.locator("#generationForm")).toBeVisible();

  const generationRequest = page.waitForRequest((request) => (
    request.method() === "POST" && new URL(request.url()).pathname === "/api/generations"
  ));
  await page.locator("#generateButton").click();
  const body = (await generationRequest).postDataJSON();
  expect(body.prompt).toBe("一张雨夜霓虹街道的电影感照片");
  expect(body.channel_id).toBe("lucen");
  expect(body.prompt_draft_id).toBe("");
  expect(body.generation_stage).toBe("final");
  expect(body).not.toHaveProperty("mode");
  expect(body.reference_ids).toEqual([]);
  expect(aiRequests).toBe(0);
});

test("GPT Image 2 model options reach generation request", {
  tag: "@responsive",
}, async ({ studioPage: page }) => {
  const channel = {
    id: "e2e-gpt-image-2",
    label: "GPT Image 2 测试渠道",
    enabled: true,
    configured: true,
    models: [
      { id: "gpt-image-2", label: "GPT Image 2" },
      { id: "gpt-image-2.5-flare", label: "GPT Image 2.5 Flare" },
    ],
    default_model: "gpt-image-2",
    price_rmb: "0.0300",
    capabilities: {
      modes: ["text2img", "img2img"],
      max_reference_images: 16,
      max_reference_image_mb: 10,
      max_reference_total_mb: 40,
      formats: ["png", "jpeg", "webp"],
    },
    limits: { max_concurrency: 2 },
  };
  await page.route("**/api/channels", (route) => route.fulfill({
    json: { version: "e2e-gpt-image-2", channels: [channel] },
  }));
  await page.route("**/api/generations", (route) => route.fulfill({
    status: 409, json: { error: "E2E 已接收请求" },
  }));
  await page.reload();
  const workspaceId = await page.locator("#workspaceList .workspace-item.active")
    .getAttribute("data-workspace-id");
  await page.locator("#directGenerationButton").click();
  await expect(page.locator("#generationForm")).toBeVisible();
  await expect(page.locator("#modelSelect")).toHaveValue("gpt-image-2");
  await expect(page.locator("#qualityControl")).toBeVisible();
  await expect(page.locator("#qualitySelect")).toHaveValue("auto");
  await expect(page.locator("#qualitySelect option")).toHaveCount(4);
  await expect(page.locator('#qualitySelect option[value="xhigh"]')).toHaveCount(0);
  await expect(page.locator('#qualitySelect option[value="max"]')).toHaveCount(0);

  await page.locator("#modelSelect").selectOption("gpt-image-2.5-flare");
  await expect(page.locator("#qualitySelect option")).toHaveCount(6);
  await page.locator("#qualitySelect").selectOption("max");
  await expect.poll(async () => page.evaluate(async (id) => {
    const data = await window.ImageGen.api("/api/workspaces");
    return data.workspaces.find((workspace) => workspace.id === id)?.settings;
  }, workspaceId)).toMatchObject({ model: "gpt-image-2.5-flare", quality: "max" });

  await page.locator("#modelSelect").selectOption("gpt-image-2");
  await expect(page.locator("#qualitySelect")).toHaveValue("auto");
  await expect(page.locator("#qualitySelect option")).toHaveCount(4);
  await expect.poll(async () => page.evaluate(async (id) => {
    const data = await window.ImageGen.api("/api/workspaces");
    return data.workspaces.find((workspace) => workspace.id === id)?.settings;
  }, workspaceId)).toMatchObject({ model: "gpt-image-2", quality: "auto" });
  await page.locator("#modelSelect").selectOption("gpt-image-2.5-flare");
  await page.locator("#qualitySelect").selectOption("max");
  await page.locator("#formatSelect").selectOption("jpeg");
  await page.locator("#transparentBackgroundControl").click();
  await expect(page.locator("#transparentBackground")).toBeChecked();
  await expect(page.locator("#formatSelect")).toHaveValue("png");
  await expect(page.locator('#formatSelect option[value="jpeg"]')).toHaveAttribute("disabled", "");
  await page.locator("#moderationSelect").selectOption("low");
  await page.locator("#promptInput").fill("透明图标");
  await expect.poll(async () => page.evaluate(async (id) => {
    const data = await window.ImageGen.api("/api/workspaces");
    return data.workspaces.find((workspace) => workspace.id === id)?.settings;
  }, workspaceId)).toMatchObject({
    model: "gpt-image-2.5-flare",
    quality: "max",
    transparent_background: true,
    moderation: "low",
  });

  const generationRequest = page.waitForRequest((request) => (
    request.method() === "POST" && new URL(request.url()).pathname === "/api/generations"
  ));
  await page.locator("#generateButton").click();
  const body = (await generationRequest).postDataJSON();
  expect(body.transparent_background).toBe(true);
  expect(body.output_format).toBe("png");
  expect(body.moderation).toBe("low");
  expect(body.model).toBe("gpt-image-2.5-flare");
  expect(body.quality).toBe("max");
});

test("workspace lifecycle remains usable", { tag: "@responsive" }, async ({
  studioPage: page,
}, testInfo) => {
  await mockConfiguredImageChannel(page);
  await page.reload();
  await expect(page.locator("#workspaceList .workspace-item").first()).toBeVisible();

  const suffix = `${testInfo.project.name}-${Date.now()}`;
  const createdName = `E2E-${suffix}`;
  const renamedName = `E2E-Renamed-${suffix}`;

  await createWorkspace(page, createdName);

  await page.locator("#libraryButton").click();
  await expect(page.locator("#libraryDialog")).toBeVisible();
  await expect(page.locator("#libraryTargetLabel")).toHaveText("随消息发送");
  await uploadLibraryImage(page, path.resolve("static/assets/starter-ocean-sky-reference.png"));
  const libraryImage = page.locator("#libraryGrid .library-card", {
    hasText: "starter-ocean-sky-reference.png",
  }).first();
  await expect(libraryImage).toBeVisible();
  await libraryImage.locator("[data-toggle-library-image]").click();
  await expect(libraryImage.locator("[data-select-library-image]")).toBeChecked();
  await expect(page.locator("#libraryDialog")).toBeVisible();
  await page.locator("#libraryConfirmButton").click();
  await expect(page.locator("#libraryDialog")).toBeHidden();
  await expect(page.locator("#chatReferenceCount")).toHaveText("1");

  const chatInput = page.locator("#chatInput");
  await expect(chatInput).toBeEditable();
  await chatInput.fill("新工作站无需刷新即可输入");
  await expect(chatInput).toHaveValue("新工作站无需刷新即可输入");
  await expect(page.locator("#promptGalleryLink"))
    .toHaveAttribute("href", "https://gpt-image2.canghe.ai/");
  await expect(page.locator("#promptGalleryLink")).toHaveAttribute("target", "_blank");

  await chatInput.blur();
  await page.keyboard.press("F2");
  await page.locator("#workspaceNameInput").fill(renamedName);
  await page.locator('#workspaceForm button[type="submit"]').click();
  await expect(page.locator("#workspaceTitle")).toHaveText(renamedName);

  await deleteWorkspace(page, renamedName);
});

test("composer close fallback keeps workspace switching interactive", {
  tag: "@responsive",
}, async ({ studioPage: page }, testInfo) => {
  const workspaceName = `E2E-Close-${testInfo.project.name}-${Date.now()}`;
  await createWorkspace(page, workspaceName);
  const target = page.locator("#workspaceList .workspace-item:not(.active)").first();
  const targetName = await target.locator(".workspace-copy strong").textContent();

  await page.locator("#directGenerationButton").click();
  await expect(page.locator("#generationForm")).toBeVisible();
  await page.locator("#generationForm").evaluate((form) => {
    form.style.animationName = "none";
  });
  await closeGenerationComposer(page);

  await expect(page.locator("#generationBackdrop")).toBeHidden({ timeout: 100 });
  await target.locator("[data-select-workspace]").click({ timeout: 1000 });
  await expect(page.locator("#workspaceTitle")).toHaveText(targetName);
  await expect(page.locator("#generationForm")).toBeHidden();

  await page.locator("#workspaceList .workspace-item", { hasText: workspaceName })
    .locator("[data-select-workspace]").click();
  await deleteWorkspace(page, workspaceName);
});

test("open generation composer does not block workspace switching", {
  tag: "@responsive",
}, async ({ studioPage: page }, testInfo) => {
  const workspaceName = `E2E-Open-${testInfo.project.name}-${Date.now()}`;
  await createWorkspace(page, workspaceName);
  const target = page.locator("#workspaceList .workspace-item:not(.active)").first();
  const targetName = await target.locator(".workspace-copy strong").textContent();

  await page.locator("#directGenerationButton").click();
  await expect(page.locator("#generationForm")).toBeVisible();
  await target.locator("[data-select-workspace]").click();

  await expect(page.locator("#workspaceTitle")).toHaveText(targetName);
  await expect(page.locator("#generationForm")).toBeHidden();

  await page.locator("#workspaceList .workspace-item", { hasText: workspaceName })
    .locator("[data-select-workspace]").click();
  await deleteWorkspace(page, workspaceName);
});

test("generation reuses an operation only after losing the submission response", {
  tag: "@responsive",
}, async ({ studioPage: page }) => {
  await mockConfiguredImageChannel(page);
  await page.reload();
  const ids = [];
  await page.route("**/api/generations", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    ids.push(route.request().postDataJSON().operation_id);
    if (ids.length === 1) return route.abort("connectionreset");
    return route.fulfill({ status: 422, json: { error: "当前参数无效" } });
  });
  await page.locator("#directGenerationButton").click();
  await page.locator("#promptInput").fill("重传测试");
  await page.locator("#generateButton").click();
  await expect(page.locator("#toastRegion")).toContainText("提交结果未知");
  await page.locator("#generateButton").click();
  await expect(page.locator("#toastRegion")).toContainText("当前参数无效");
  await page.locator("#generateButton").click();
  await expect.poll(() => ids.length).toBe(3);
  expect(ids[0]).toMatch(/^[a-f0-9]{32}$/);
  expect(ids[0]).toBe(ids[1]);
  expect(ids[2]).not.toBe(ids[1]);
});

test("generation submissions queue independently across workspace switching", {
  tag: "@responsive",
}, async ({ studioPage: page }, testInfo) => {
  await mockConfiguredImageChannel(page);
  await page.reload();
  const workspaceName = `E2E-Stalled-${testInfo.project.name}-${Date.now()}`;
  await createWorkspace(page, workspaceName);
  const workspace = page.locator("#workspaceList .workspace-item.active");
  const workspaceId = await workspace.getAttribute("data-workspace-id");
  const target = page.locator("#workspaceList .workspace-item:not(.active)").first();
  const targetName = await target.locator(".workspace-copy strong").textContent();
  const generationResponses = deferred();
  const requests = [];

  await page.route("**/api/generations", async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    const body = route.request().postDataJSON();
    const index = requests.push(body);
    await generationResponses.promise;
    await route.fulfill({
      status: 202,
      json: {
        job: {
          id: `e2e-submission-${index}`,
          workspace_id: body.workspace_id,
          status: "canceled",
          progress_percent: 0,
          queue_position: null,
          queue_total: 0,
          estimated_end_at: null,
          is_over_estimate: false,
          kind: "image",
          channel_id: body.channel_id,
          channel: "E2E 渠道",
          mode: body.reference_ids?.length ? "img2img" : "text2img",
          prompt: body.prompt,
          model: body.model,
          size: body.size,
          quality: "high",
          output_format: body.output_format,
          compression: body.compression,
          requested_count: body.batch_count,
          price_per_image_rmb: "0.0300",
          reserved_amount_rmb: "0.0000",
          charged_amount_rmb: "0.0000",
          created_at: new Date().toISOString(),
          started_at: null,
          finished_at: new Date().toISOString(),
          error_message: "",
          items: [],
        },
      },
    });
  });

  try {
    await page.locator("#directGenerationButton").click();
    await expect(page.locator("#generationForm")).toBeVisible();
    await page.locator("#promptInput").fill("同一工作站连续提交两笔生成");
    await page.locator("#generateButton").click();
    await page.locator("#generateButton").click();
    await expect(page.locator("#generateButtonLabel")).toHaveText("开始生成");
    await expect(page.locator("#generateButton")).toBeEnabled();
    await expect(page.locator("#generateButton")).toHaveAttribute(
      "title",
      "已有 2 笔正在提交",
    );
    await expect.poll(() => requests.length).toBe(2);
    expect(requests.map((body) => body.workspace_id)).toEqual([workspaceId, workspaceId]);
    expect(requests.map((body) => body.prompt)).toEqual([
      "同一工作站连续提交两笔生成",
      "同一工作站连续提交两笔生成",
    ]);
    expect(requests[0].operation_id).not.toBe(requests[1].operation_id);
    await target.locator("[data-select-workspace]").click();
    await expect(page.locator("#workspaceTitle")).toHaveText(targetName);
    await expect(page.locator("#generationForm")).toBeHidden();
    await expect(page.locator("#workspaceList .workspace-item", { hasText: workspaceName })
      .locator("[data-delete-workspace]")).toBeDisabled();
  } finally {
    generationResponses.resolve();
  }

  await expect(page.locator("#workspaceList .workspace-item", { hasText: workspaceName })
    .locator("[data-delete-workspace]")).toBeEnabled();
  await page.locator("#workspaceList .workspace-item", { hasText: workspaceName })
    .locator("[data-select-workspace]").click();
  await deleteWorkspace(page, workspaceName);
});

test("active generation permits prompt reuse and cancellation remains available", {
  tag: "@responsive",
}, async ({ studioPage: page }) => {
  const workspace = page.locator("#workspaceList .workspace-item.active");
  await expect(workspace).toBeVisible();
  const workspaceId = await workspace.getAttribute("data-workspace-id");
  const createdAt = new Date().toISOString();
  const activeJob = {
    id: "e2e-running-job",
    workspace_id: workspaceId,
    status: "running",
    progress_percent: 35,
    queue_position: null,
    queue_total: 0,
    estimated_end_at: null,
    is_over_estimate: false,
    kind: "image",
    channel_id: "e2e",
    channel: "E2E 渠道",
    mode: "text2img",
    prompt: "正在生成的提示词",
    model: "e2e-model",
    size: "1024x1024",
    quality: "high",
    output_format: "png",
    compression: null,
    transparent_background: false,
    requested_count: 1,
    price_per_image_rmb: "0.0300",
    charged_rmb: "0.0000",
    reserved_rmb: "0.0300",
    created_at: createdAt,
    started_at: createdAt,
    completed_at: null,
    succeeded_count: 0,
    failed_count: 0,
    canceled_count: 0,
    can_cancel: true,
    references: [],
    items: [],
  };
  const canceledJob = {
    ...activeJob,
    status: "canceled",
    progress_percent: 100,
    reserved_rmb: "0.0000",
    completed_at: createdAt,
    canceled_count: 1,
    can_cancel: false,
  };
  let canceled = false;

  await page.route(`**/api/generations/${activeJob.id}/cancel`, async (route) => {
    canceled = true;
    await route.fulfill({ json: { job: canceledJob } });
  });
  await page.route("**/api/generations*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/generations/active") {
      await route.fulfill({ json: { jobs: canceled ? [] : [activeJob] } });
      return;
    }
    if (url.pathname === "/api/generations") {
      await route.fulfill({ json: { jobs: [canceled ? canceledJob : activeJob], queue_total: 0 } });
      return;
    }
    await route.continue();
  });
  await page.route("**/api/workspaces/*/messages?*", async (route) => {
    await route.fulfill({
      json: {
        messages: [{
          id: "e2e-prompt-draft",
          role: "assistant",
          kind: "prompt_draft",
          content: "需求确认",
          payload: {
            summary_zh: "已确认需求",
            prompt: "可复用的生图提示词",
            reference_ids: [],
            language: "zh",
          },
          provider_label: "E2E 助手",
          elapsed_seconds: 1,
          created_at: createdAt,
          attachments: [],
        }],
        total: 1,
        has_more: false,
        context: null,
        conversation_operation: { busy: false },
      },
    });
  });

  await page.reload();
  const reusePrompt = page.locator("[data-use-prompt-draft]");
  await expect(reusePrompt).toBeEnabled();
  await reusePrompt.click();
  await expect(page.locator("#generationForm")).toBeVisible();
  if (page.viewportSize().width >= 640) {
    await expect(page.locator("#generationBackButton")).toBeHidden();
  } else {
    await expect(page.locator("#generationBackButton")).toBeEnabled();
  }
  await closeGenerationComposer(page);
  await expect(page.locator("#chatForm")).toBeVisible();

  const jobCard = page.locator(`[data-job-id="${activeJob.id}"]`);
  await expect(jobCard.locator("[data-job-status-label]")).toHaveText("生成中");
  await expect(jobCard.locator("[data-job-charge]")).toHaveText("¥0.03 预占 · ¥0.00 已扣");
  await jobCard.getByRole("button", { name: "取消" }).click();
  await expect(jobCard.locator("[data-job-status-label]")).toHaveText("已取消");
  await expect(jobCard.locator("[data-job-charge]")).toHaveText("¥0.00 已扣");
  await expect(jobCard.getByRole("button", { name: "取消" })).toBeHidden();
  await expect(reusePrompt).toBeEnabled();
  await expect(page.locator("#chatInput")).toBeEditable();
  await expect(page.getByText("取消中", { exact: true })).toHaveCount(0);
});

test("reconnecting generation shows bounded retry progress", {
  tag: "@responsive",
}, async ({ studioPage: page }) => {
  const workspaceId = await page.locator("#workspaceList .workspace-item.active")
    .getAttribute("data-workspace-id");
  const createdAt = new Date().toISOString();
  const reconnectingJob = {
    id: "e2e-reconnecting-job",
    workspace_id: workspaceId,
    status: "reconnecting",
    progress_percent: 1,
    queue_position: null,
    queue_total: 0,
    estimated_end_at: null,
    is_over_estimate: false,
    kind: "image",
    channel_id: "e2e",
    channel: "E2E 渠道",
    mode: "text2img",
    prompt: "等待渠道重连",
    model: "e2e-model",
    size: "1024x1024",
    quality: "high",
    output_format: "png",
    compression: null,
    transparent_background: false,
    requested_count: 1,
    price_per_image_rmb: "0.0300",
    charged_rmb: "0.0000",
    reserved_rmb: "0.0300",
    created_at: createdAt,
    started_at: createdAt,
    completed_at: null,
    succeeded_count: 0,
    failed_count: 0,
    canceled_count: 0,
    can_cancel: true,
    references: [],
    items: [{
      id: "e2e-reconnecting-item",
      position: 0,
      status: "reconnecting",
      retry_count: 1,
      retry_limit: 5,
      error: "渠道请求超时，正在重连 1/5",
      image_url: null,
      thumbnail_url: null,
    }],
  };

  await page.route("**/api/generations*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/generations/active") {
      await route.fulfill({ json: { jobs: [reconnectingJob] } });
      return;
    }
    if (url.pathname === "/api/generations") {
      await route.fulfill({ json: { jobs: [reconnectingJob], queue_total: 0 } });
      return;
    }
    await route.continue();
  });

  await page.reload();
  const jobCard = page.locator(`[data-job-id="${reconnectingJob.id}"]`);
  await expect(jobCard.locator("[data-job-status-label]")).toHaveText("正在重连 1/5");
  await expect(jobCard.locator(".output-placeholder")).toContainText("正在重连 1/5");
  await expect(jobCard.getByRole("button", { name: "取消" })).toBeVisible();
});

test("failed generation shows the provider reason and can retry", {
  tag: "@responsive",
}, async ({ studioPage: page }) => {
  const workspaceId = await page.locator("#workspaceList .workspace-item.active")
    .getAttribute("data-workspace-id");
  const createdAt = new Date().toISOString();
  const reason = "渠道错误：请上传需要转换的照片";
  const failedJob = {
    id: "e2e-failed-job",
    workspace_id: workspaceId,
    status: "failed",
    progress_percent: 100,
    queue_position: null,
    queue_total: 0,
    estimated_end_at: null,
    is_over_estimate: false,
    kind: "image",
    channel: "E2E 渠道",
    prompt: "把这张照片转换成涂鸦插画",
    model: "e2e-image",
    size: "1024x1024",
    quality: "low",
    requested_count: 2,
    charged_rmb: "0.0000",
    reserved_rmb: "0.0000",
    created_at: createdAt,
    succeeded_count: 0,
    failed_count: 2,
    canceled_count: 0,
    can_cancel: false,
    can_retry: true,
    transparent_background: false,
    items: [0, 1].map((position) => ({
      id: `e2e-failed-item-${position}`,
      position,
      status: "failed",
      error: reason,
      image_url: null,
      thumbnail_url: null,
    })),
  };
  const queuedJob = {
    ...failedJob,
    status: "queued",
    progress_percent: 0,
    reserved_rmb: "0.0600",
    failed_count: 0,
    can_cancel: true,
    can_retry: false,
    completed_at: null,
    items: failedJob.items.map((item) => ({
      ...item,
      status: "queued",
      error: null,
    })),
  };
  let currentJob = failedJob;
  let retryRequest = null;
  let releaseRetry;
  const retryGate = new Promise((resolve) => {
    releaseRetry = resolve;
  });

  await page.route("**/api/generations/*/retry", async (route) => {
    retryRequest = route.request();
    await retryGate;
    currentJob = queuedJob;
    await route.fulfill({ status: 202, json: { job: queuedJob } });
  });
  await page.route("**/api/generations*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/generations/active") {
      await route.fulfill({
        json: { jobs: currentJob.status === "queued" ? [currentJob] : [] },
      });
      return;
    }
    if (url.pathname === "/api/generations") {
      await route.fulfill({ json: { jobs: [currentJob], queue_total: 0 } });
      return;
    }
    await route.continue();
  });

  await page.reload();
  const jobCard = page.locator(`[data-job-id="${failedJob.id}"]`);
  await expect(jobCard.locator("[data-job-error]")).toBeVisible();
  await expect(jobCard.locator("[data-job-error-message]")).toHaveText(reason);
  await expect(jobCard.getByText(reason, { exact: true })).toHaveCount(1);

  const retryButton = jobCard.getByRole("button", { name: "重试生成" });
  await expect(retryButton).toBeVisible();
  await retryButton.click();
  await expect.poll(() => retryRequest?.method()).toBe("POST");
  await expect(retryButton).toBeDisabled();
  releaseRetry();
  await expect(jobCard.locator("[data-job-status-label]")).toHaveText("排队中");
  await expect(retryButton).toBeHidden();
  await expect(jobCard.getByRole("button", { name: "取消" })).toBeVisible();
});

test("latest toast does not cover the generation composer", {
  tag: "@responsive",
}, async ({ studioPage: page }) => {
  const workspaceName = `E2E-Toast-${Date.now()}`;
  await createWorkspace(page, workspaceName);
  await page.locator("#directGenerationButton").click();
  await expect(page.locator("#generationForm")).toBeVisible();

  await page.evaluate(() => {
    window.ImageGen.toast("较早的提示", "info");
    window.ImageGen.toast("图库原图累计不能超过 2 GiB", "error");
  });
  const toast = page.locator("#toastRegion .toast");
  await expect(toast).toHaveCount(1);
  await expect(toast).toContainText("图库原图累计不能超过 2 GiB");
  await expect.poll(() => page.locator("#toastRegion").evaluate(
    (region) => region.matches(":popover-open"),
  )).toBe(true);

  const toastBox = await toast.boundingBox();
  const composerBox = await page.locator("#generationForm").boundingBox();
  const workspaceViewBox = await page.locator("#conversationView").boundingBox();
  expect(toastBox).not.toBeNull();
  expect(composerBox).not.toBeNull();
  expect(workspaceViewBox).not.toBeNull();
  expect(composerBox.y).toBeCloseTo(workspaceViewBox.y, 0);
  expect(rectanglesOverlap(toastBox, composerBox)).toBe(false);
  await closeGenerationComposer(page);
  await deleteWorkspace(page, workspaceName);
});
