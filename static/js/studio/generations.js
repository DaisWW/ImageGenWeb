(() => {
  "use strict";

  const {
    StudioApp,
    UI,
    STATUS,
    TERMINAL,
    ACTIVE_POLL_INTERVAL,
    JOB_ELEMENT_SELECTOR,
    setText,
    setHidden,
    setDisabled,
  } = window.ImageGenStudio;

  Object.assign(StudioApp.prototype, {
    generationSubmissionMap(workspaceId, create = false) {
      if (!workspaceId) return null;
      let submissions = this.generationSubmissions.get(workspaceId);
      if (!submissions && create) {
        submissions = new Map();
        this.generationSubmissions.set(workspaceId, submissions);
      }
      return submissions || null;
    },

    generationSubmissionList(workspaceId = this.activeWorkspace?.id) {
      return [...(this.generationSubmissionMap(workspaceId)?.values() || [])];
    },

    workspaceHasGenerationSubmission(workspaceId = this.activeWorkspace?.id) {
      return Boolean(this.generationSubmissionMap(workspaceId)?.size);
    },

    removeGenerationSubmission(workspaceId, operationId) {
      const submissions = this.generationSubmissionMap(workspaceId);
      if (!submissions) return;
      submissions.delete(operationId);
      if (!submissions.size) this.generationSubmissions.delete(workspaceId);
    },

    workspaceJobMap(workspaceId, create = false) {
      if (!workspaceId) return null;
      let jobs = this.workspaceJobs.get(workspaceId);
      if (!jobs && create) {
        jobs = new Map();
        this.workspaceJobs.set(workspaceId, jobs);
      }
      return jobs || null;
    },

    workspaceJobList(workspaceId = this.activeWorkspace?.id) {
      return [...(this.workspaceJobMap(workspaceId) || new Map()).values()];
    },

    setWorkspaceJob(job) {
      if (!job?.workspace_id || !job?.id) return;
      if (TERMINAL.has(job.status)) {
        this.removeWorkspaceJob(job.workspace_id, job.id);
        return;
      }
      this.workspaceJobMap(job.workspace_id, true).set(String(job.id), job);
    },

    removeWorkspaceJob(workspaceId, jobId) {
      const jobs = this.workspaceJobMap(workspaceId);
      if (!jobs) return;
      jobs.delete(String(jobId));
      if (!jobs.size) this.workspaceJobs.delete(workspaceId);
    },

    updatePrice() {
      const count = this.generationCount();
      const unit = "张";
      const candidates = this.generationRoutingCandidates({
        channel_id: this.el.channelSelect?.value || "__auto__",
        model: this.el.modelSelect?.value || "",
        size: this.el.sizeInput?.value || "",
        output_format: this.el.formatSelect?.value || "",
      });
      const price = candidates.length
        ? Math.max(...candidates.map((channel) => Number(channel.price_rmb || 0)))
        : 0;
      const strategy = this.el.generationStrategy?.value || "sample";
      const suffix = strategy === "explore" ? "探索方案" : unit;
      this.el.priceEstimateLabel.textContent = `${count} ${suffix}预计总价`;
      this.el.priceEstimate.textContent = UI.money(price * count);
      this.channels.forEach((channel) => {
        const option = [...this.el.channelSelect.options]
          .find((item) => item.value === channel.id);
        if (option) {
          const unitPrice = UI.money(channel.price_rmb);
          option.textContent = `${channel.label} · ${unitPrice}/${unit}${channel.configured ? "" : " · 未配置"}`;
        }
      });
    },

    async submitGeneration(event) {
      event.preventDefault();
      if (!this.activeWorkspace) {
        UI.toast("暂无可用渠道", "error");
        return;
      }
      const workspace = this.activeWorkspace;
      if (this.referenceUploadPending) {
        UI.toast("请等待图片上传完成或取消上传", "info");
        return;
      }
      if (!this.currentChannel()) {
        UI.toast("暂无可用渠道", "error");
        return;
      }
      if (!this.validateSizeInput(true)) return;
      const selection = this.currentSelection(workspace.id);
      const omitted = this.trimReferenceSelection(selection, this.generationReferenceLimit());
      if (omitted) {
        this.renderReferences();
        UI.toast(`渠道垫图上限已更新，已取消 ${omitted} 张超限图片`, "info");
      }
      const referenceIds = this.orderedGenerationReferenceIds(workspace.id, selection);
      const maskEdit = this.pendingMaskEdit?.workspaceId === workspace.id
        ? this.pendingMaskEdit
        : null;
      if (maskEdit && (
        referenceIds.length !== 1
        || referenceIds[0] !== maskEdit.assetId
      )) {
        this.invalidatePendingMaskEdit("局部重绘原图已变化，请重新框选区域");
        return;
      }
      const reviewedDraft = this.currentPromptDraft();
      const settings = {
        ...this.collectSettings(),
        reference_ids: [...referenceIds],
      };
      if (settings.generation_strategy === "explore" && !reviewedDraft) {
        UI.toast("探索方案需要先使用 AI 整理最终提示词", "error");
        return;
      }
      this.updatePromptReviewState();
      const canvasResolution = this.canvasConflict?.resolution || "";
      if (this.canvasConflict && !canvasResolution) {
        UI.toast("请先处理对话画幅与当前尺寸的冲突", "error");
        return;
      }
      if (!settings.prompt.trim()) {
        UI.toast("请输入提示词", "error");
        this.el.promptInput.focus();
        return;
      }
      if (!this.generationRoutingCandidates(
        settings,
        workspace.id,
        { requiresMask: Boolean(maskEdit) },
      ).length) {
        UI.toast(
          maskEdit
            ? "所选渠道或模型未启用局部重绘蒙版能力"
            : "所选渠道不支持当前模型、模式、格式或垫图数量",
          "error",
        );
        return;
      }
      settings.prompt_draft_id = reviewedDraft?.id || "";
      const requestSettings = { ...settings };
      delete requestSettings.mode;
      const requestBody = {
        workspace_id: workspace.id,
        ...requestSettings,
        canvas_resolution: canvasResolution,
        reference_ids: [...referenceIds],
      };
      if (maskEdit) requestBody.mask_target_asset_id = maskEdit.assetId;
      const signature = JSON.stringify(requestBody);
      // Mask retries share the lifetime of the edit, so old blobs are not retained.
      const owner = maskEdit || this;
      const unconfirmed = owner.unconfirmedGenerations ??= new Map();
      const pending = unconfirmed.get(signature);
      const operationId = pending?.pop() || this.newMessageId();
      if (!pending?.length) unconfirmed.delete(signature);
      const operation = { operation_id: operationId };
      requestBody.operation_id = operationId;
      let submissionBody = requestBody;
      if (maskEdit) {
        const form = new FormData();
        form.append("payload", JSON.stringify(requestBody));
        form.append("mask", maskEdit.blob, "mask.png");
        submissionBody = form;
      }
      this.generationSubmissionMap(workspace.id, true).set(operationId, operation);
      this.updateInteractionState();
      let awaitingResponse = false;
      let restorePending = Boolean(pending);
      try {
        await this.flushSettings(workspace.id);
        awaitingResponse = true;
        const data = await UI.api("/api/generations", {
          method: "POST",
          body: submissionBody,
        });
        if (!data?.job?.id) throw new Error("未收到任务编号，请用相同参数重试");
        awaitingResponse = false;
        restorePending = false;
        this.setWorkspaceJob(data.job);
        this.schedulePoll(ACTIVE_POLL_INTERVAL);
        this.updateWorkspaceJobDisplays();
        if (this.activeWorkspace?.id === workspace.id) {
          this.jobs = [data.job, ...this.jobs.filter((job) => job.id !== data.job.id)];
          this.renderJobs();
          if (maskEdit && this.pendingMaskEdit === maskEdit) {
            this.clearPendingMaskEdit({ silent: true });
          }
          if (!this.pendingMaskEdit) this.setComposerMode("chat");
        }
        await this.refreshBalance();
        UI.toast(data.replayed ? "已找回原任务，未重复预占" : `任务已提交，${UI.money(Number(data.job.price_per_image_rmb) * data.job.requested_count)} 已预占`, "success");
      } catch (error) {
        const uncertain = !error.status || error.status >= 500 || error.status === 408
          || error.code === "conversation_operation_conflict";
        if (awaitingResponse ? uncertain : restorePending) {
          const ids = unconfirmed.get(signature) || [];
          ids.push(operationId);
          unconfirmed.set(signature, ids);
        }
        if (error?.code === "prompt_canvas_conflict") {
          if (this.activeWorkspace?.id === workspace.id) {
            if (this.canvasConflict) this.canvasConflict.resolution = "";
            this.updatePromptReviewState();
          }
        }
        UI.toast(awaitingResponse && uncertain
          ? "任务提交结果未知，请在当前页面用相同参数重试以查询原任务"
          : error.message, "error");
      } finally {
        this.removeGenerationSubmission(workspace.id, operationId);
        this.updateInteractionState();
      }
    },

    async cancelGenerationJob(job) {
      if (!job?.id) return;
      const visible = this.activeWorkspace?.id === job.workspace_id;
      const optimistic = this.optimisticCanceledJob(job);
      if (visible) {
        if (!this.jobs.some((entry) => entry.id === job.id)) this.jobs.unshift(job);
      }
      this.applyJobUpdate(optimistic);
      try {
        const canceledJob = await this.requestGenerationCancellation(job.id);
        this.applyJobUpdate(canceledJob);
      } catch (error) {
        this.applyJobUpdate(job);
        UI.toast(error.message, "error");
      }
    },

    async requestGenerationCancellation(jobId) {
      const data = await UI.api(`/api/generations/${jobId}/cancel`, { method: "POST" });
      await this.refreshBalance();
      return data.job;
    },

    async retryGenerationJob(job) {
      if (!job?.id) return;
      const jobId = String(job.id);
      this.jobMutationVersions.set(jobId, (this.jobMutationVersions.get(jobId) || 0) + 1);
      try {
        const data = await UI.api(`/api/generations/${job.id}/retry`, { method: "POST" });
        this.jobMutationVersions.set(jobId, (this.jobMutationVersions.get(jobId) || 0) + 1);
        this.applyJobUpdate(data.job);
        this.schedulePoll(ACTIVE_POLL_INTERVAL);
        await this.refreshBalance();
        UI.toast("失败图片已重新排队", "success");
      } catch (error) {
        UI.toast(error.message, "error");
      }
    },

    async loadJobs(workspaceId = this.activeWorkspace?.id) {
      if (!workspaceId) return;
      return this.runSingleFlight(this.loadingJobWorkspaces, workspaceId, async () => {
        const mutationVersions = new Map(this.jobMutationVersions);
        try {
          const data = await UI.api(`/api/generations?workspace_id=${encodeURIComponent(workspaceId)}&limit=100`);
          const currentJobs = new Map(this.jobs.map((job) => [String(job.id), job]));
          const jobs = data.jobs.map((job) => {
            const jobId = String(job.id);
            const current = currentJobs.get(jobId);
            const changedDuringRequest = (this.jobMutationVersions.get(jobId) || 0)
              !== (mutationVersions.get(jobId) || 0);
            return current && (this.retryingJobs.has(jobId) || changedDuringRequest
              || (TERMINAL.has(current.status) && !TERMINAL.has(job.status)))
              ? current
              : job;
          });
          const activeJobs = jobs.filter((job) => (
            !TERMINAL.has(job.status) && !this.cancelingJobs.has(job.id)
          ));
          if (activeJobs.length) {
            this.workspaceJobs.set(workspaceId, new Map(
              activeJobs.map((job) => [String(job.id), job]),
            ));
          } else {
            this.workspaceJobs.delete(workspaceId);
          }
          this.updateWorkspaceJobDisplays();
          if (this.activeWorkspace?.id === workspaceId) {
            this.jobs = jobs;
            this.renderJobs();
          }
        } catch (error) {
          UI.toast(error.message, "error");
        }
      });
    },

    async loadWorkspaceJobs() {
      return this.runSingleFlight(this.loadingWorkspaceJobs, "active", async () => {
        try {
          const data = await UI.api("/api/generations/active");
          const grouped = new Map();
          data.jobs
            .filter((job) => !this.cancelingJobs.has(job.id) && !TERMINAL.has(job.status))
            .forEach((job) => {
              let jobs = grouped.get(job.workspace_id);
              if (!jobs) {
                jobs = new Map();
                grouped.set(job.workspace_id, jobs);
              }
              jobs.set(String(job.id), job);
            });
          this.workspaceJobs = grouped;
          this.updateWorkspaceJobDisplays();
        } catch {
          // 当前工作站请求会显示持续性的 API 错误。
        }
      });
    },

    renderJobs() {
      this.renderMessages();
      this.updateMetrics();
    },

    jobCard(job) {
      const article = document.createElement("article");
      article.innerHTML = `
        <header class="job-header">
          <div class="job-heading">
            <span class="status-badge" data-job-status><span></span><span data-job-status-label></span></span>
            <span class="queue-note" data-job-queue hidden></span>
            <span class="job-time" data-job-time></span>
          </div>
          <div class="job-actions">
            <span data-job-eta hidden><i data-lucide="clock-3"></i><span></span></span>
            <button class="button ghost small" type="button" data-job-mask-preview data-image-preview="true" hidden><i data-lucide="scan-line"></i>查看重绘区域</button>
            <button class="button ghost small" type="button" data-job-retry hidden><i data-lucide="refresh-cw"></i>重试生成</button>
            <button class="button danger small" type="button" data-job-cancel hidden><i data-lucide="square"></i>取消</button>
          </div>
        </header>
        <div class="job-progress"><span data-job-progress></span></div>
        <div class="job-body">
          <div class="job-copy">
            <p data-job-prompt></p>
            <div class="job-meta">
              <span data-job-channel></span><span data-job-model></span>
              <span data-job-size></span><span data-job-quality></span>
              <span data-job-count></span><span data-job-charge></span>
            </div>
            <div class="job-error" data-job-error role="alert" hidden>
              <i data-lucide="circle-alert"></i>
              <span><strong>失败原因：</strong><span data-job-error-message></span></span>
            </div>
          </div>
          <div class="output-grid"></div>
        </div>`;
      this.updateJobCard(article, job);
      return article;
    },

    getJobElements(article) {
      let elements = this.jobElementCache.get(article);
      if (elements) return elements;
      const fields = {};
      article.querySelectorAll(JOB_ELEMENT_SELECTOR).forEach((element) => {
        Object.keys(element.dataset).forEach((key) => {
          fields[key] = element;
        });
        if (element.classList.contains("output-grid")) fields.outputGrid = element;
      });
      elements = {
        status: fields.jobStatus,
        statusLabel: fields.jobStatusLabel,
        queue: fields.jobQueue,
        time: fields.jobTime,
        eta: fields.jobEta,
        etaLabel: fields.jobEta.querySelector("span"),
        maskPreview: fields.jobMaskPreview,
        retry: fields.jobRetry,
        cancel: fields.jobCancel,
        progress: fields.jobProgress,
        prompt: fields.jobPrompt,
        channel: fields.jobChannel,
        model: fields.jobModel,
        size: fields.jobSize,
        quality: fields.jobQuality,
        count: fields.jobCount,
        charge: fields.jobCharge,
        error: fields.jobError,
        errorMessage: fields.jobErrorMessage,
        outputGrid: fields.outputGrid,
      };
      this.jobElementCache.set(article, elements);
      return elements;
    },

    updateJobCard(article, job) {
      const [defaultStatusLabel, statusClass] = STATUS[job.status] || [job.status, ""];
      const reconnecting = (job.items || []).filter((item) => item.status === "reconnecting");
      const retryCount = Math.max(...reconnecting.map((item) => item.retry_count ?? 0), 0);
      const retryLimit = Math.max(...reconnecting.map((item) => item.retry_limit ?? 5), 5);
      const statusLabel = reconnecting.length
        ? `正在重连 ${retryCount}/${retryLimit}`
        : defaultStatusLabel;
      const enteringClass = article.classList.contains("timeline-enter") ? " timeline-enter" : "";
      const className = `job-card timeline-job ${statusClass}${enteringClass}`;
      if (article.className !== className) article.className = className;
      if (article.dataset.jobId !== String(job.id)) article.dataset.jobId = job.id;
      if (article.dataset.jobStatus !== job.status) article.dataset.jobStatus = job.status;
      const elements = this.getJobElements(article);
      const statusClassName = `status-badge ${statusClass}`;
      if (elements.status.className !== statusClassName) elements.status.className = statusClassName;
      setText(elements.statusLabel, statusLabel);

      setHidden(elements.queue, job.status !== "queued");
      setText(elements.queue, job.status === "queued"
        ? `第 ${job.queue_position || "-"} 个任务 / 共 ${job.queue_total || 0} 个`
        : "");
      setText(elements.time, UI.dateTime(job.created_at));

      setHidden(elements.eta, !job.estimated_end_at);
      setText(elements.etaLabel, job.estimated_end_at
        ? (job.is_over_estimate ? "仍在处理" : `预计 ${UI.timeOnly(job.estimated_end_at)}`)
        : "");
      const maskTarget = job.has_mask && job.mask_url
        ? job.references?.find((asset) => asset.id === job.mask_target_asset_id)
        : null;
      setHidden(elements.maskPreview, !maskTarget);
      if (maskTarget) {
        const resultUrl = job.items?.find((item) => item.image_url)?.image_url;
        elements.maskPreview.dataset.imagePreviewSrc = resultUrl || maskTarget.url;
        elements.maskPreview.dataset.imagePreviewTitle = resultUrl ? "生成结果" : "局部重绘原图";
        elements.maskPreview.dataset.imagePreviewMaskUrl = job.mask_url;
        elements.maskPreview.dataset.imagePreviewMaskSource = maskTarget.url;
        elements.maskPreview.dataset.imagePreviewMaskInitial = "true";
      }
      setHidden(elements.cancel, !job.can_cancel);
      if (job.can_cancel) {
        if (elements.cancel.dataset.cancelJob !== String(job.id)) {
          elements.cancel.dataset.cancelJob = job.id;
        }
      } else if ("cancelJob" in elements.cancel.dataset) {
        delete elements.cancel.dataset.cancelJob;
      }
      const retrying = this.retryingJobs.has(String(job.id));
      article.dataset.jobRetrying = String(retrying);
      setHidden(elements.retry, !job.can_retry);
      setDisabled(elements.retry, retrying);
      if (job.can_retry) {
        if (elements.retry.dataset.retryJob !== String(job.id)) {
          elements.retry.dataset.retryJob = job.id;
        }
      } else if ("retryJob" in elements.retry.dataset) {
        delete elements.retry.dataset.retryJob;
      }

      const progressWidth = `${job.progress_percent}%`;
      if (elements.progress.style.width !== progressWidth) {
        elements.progress.style.width = progressWidth;
      }
      setText(elements.prompt, job.prompt);
      setText(elements.channel, job.channel);
      setText(elements.model, job.model);
      setText(elements.size, job.size);
      setText(elements.quality, job.quality);
      setText(elements.count, `${job.succeeded_count}/${job.requested_count} 张`);
      setText(elements.charge, UI.generationChargeLabel(job));
      const failureReasons = [...new Set(
        (job.items || [])
          .filter((item) => ["failed", "interrupted"].includes(item.status))
          .map((item) => String(item.error || "").trim())
          .filter(Boolean),
      )];
      setHidden(elements.error, !failureReasons.length);
      setText(elements.errorMessage, failureReasons.join("；"));
      this.reconcileOutputTiles(elements.outputGrid, job);
      if (!elements.eta.hidden) UI.icons(elements.eta);
      if (!elements.maskPreview.hidden) UI.icons(elements.maskPreview);
      if (!elements.retry.hidden) UI.icons(elements.retry);
      if (!elements.cancel.hidden) UI.icons(elements.cancel);
      if (!elements.error.hidden) UI.icons(elements.error);
      return article;
    },

    reconcileOutputTiles(grid, job) {
      const existing = new Map(
        [...grid.children].map((node) => [node.dataset.itemId, node]),
      );
      const desired = new Set();
      job.items.forEach((item, index) => {
        desired.add(item.id);
        let tile = existing.get(item.id);
        if (tile) this.updateOutputTile(tile, job, item);
        else tile = this.outputTile(job, item);
        const current = grid.children[index];
        if (current !== tile) grid.insertBefore(tile, current || null);
      });
      [...grid.children].forEach((node) => {
        if (!desired.has(node.dataset.itemId)) node.remove();
      });
    },

    outputTile(job, item) {
      const button = document.createElement("button");
      button.type = "button";
      return this.updateOutputTile(button, job, item);
    },

    updateOutputTile(button, job, item) {
      const imageUrl = item.thumbnail_url || item.image_url || "";
      const retryCount = item.retry_count ?? 0;
      const retryLimit = item.retry_limit ?? 5;
      const imageArrived = button.isConnected && !button.dataset.imageUrl && Boolean(imageUrl);
      const contentChanged = button.dataset.imageUrl !== imageUrl
        || (!imageUrl && (
          button.dataset.itemStatus !== item.status
          || (item.status === "reconnecting"
            && (button.dataset.retryCount !== String(retryCount)
              || button.dataset.retryLimit !== String(retryLimit)))
        ));
      const transparencyClass = job.transparent_background ? " has-transparency" : "";
      const arrivedClass = button.classList.contains("result-arrived") ? " result-arrived" : "";
      const className = `output-tile ${item.status}${transparencyClass}${arrivedClass}`;
      if (button.className !== className) button.className = className;
      if (button.dataset.jobId !== String(job.id)) button.dataset.jobId = job.id;
      if (button.dataset.itemId !== String(item.id)) button.dataset.itemId = item.id;
      if (button.dataset.itemStatus !== item.status) button.dataset.itemStatus = item.status;
      if (button.dataset.imageUrl !== imageUrl) button.dataset.imageUrl = imageUrl;
      if (button.dataset.retryCount !== String(retryCount)) button.dataset.retryCount = retryCount;
      if (button.dataset.retryLimit !== String(retryLimit)) button.dataset.retryLimit = retryLimit;
      setDisabled(button, !item.image_url);
      if (!contentChanged) return button;
      if (imageUrl) {
        const image = document.createElement("img");
        image.src = imageUrl;
        image.alt = `生成结果 ${item.position + 1}`;
        image.loading = "lazy";
        image.decoding = "async";
        this.prepareImageReveal(image);
        button.replaceChildren(image);
      } else {
        const placeholder = document.createElement("span");
        placeholder.className = "output-placeholder";
        const icon = ["failed", "interrupted"].includes(item.status)
          ? "circle-alert" : item.status === "canceled" ? "ban" : "loader-circle";
        const label = item.status === "reconnecting"
          ? `正在重连 ${retryCount}/${retryLimit}`
          : STATUS[item.status]?.[0] || "等待";
        placeholder.innerHTML = `<i data-lucide="${icon}"></i><small>${label}</small>`;
        button.replaceChildren(placeholder);
        UI.icons(button);
      }
      if (imageArrived) {
        button.classList.add("result-arrived");
        button.addEventListener("animationend", () => button.classList.remove("result-arrived"), { once: true });
      }
      return button;
    },

    applyJobUpdate(job) {
      const index = this.jobs.findIndex((entry) => entry.id === job.id);
      if (index >= 0) this.jobs[index] = job;
      this.setWorkspaceJob(job);
      this.updateWorkspaceJobDisplays();
      this.renderJobs();
    },

    optimisticCanceledJob(job) {
      const completedAt = new Date().toISOString();
      const items = (job.items || []).map((item) => (
        ["queued", "running", "canceling", "reconnecting"].includes(item.status)
          ? { ...item, status: "canceled", completed_at: completedAt, image_url: null, thumbnail_url: null }
          : item
      ));
      const succeededCount = items.filter((item) => item.status === "succeeded").length;
      return {
        ...job,
        status: succeededCount ? "partial" : "canceled",
        progress_percent: 100,
        completed_at: completedAt,
        can_cancel: false,
        reserved_rmb: "0.0000",
        canceled_count: items.filter((item) => item.status === "canceled").length,
        items,
      };
    },

    async handleJobClick(event) {
      const retry = event.target.closest("[data-retry-job]");
      if (retry) {
        const jobId = retry.dataset.retryJob;
        if (this.retryingJobs.has(jobId)) return;
        const job = this.jobs.find((entry) => String(entry.id) === jobId)
          || this.workspaceJobList(this.activeWorkspace?.id)
            .find((entry) => String(entry.id) === jobId);
        if (!job || String(job.id) !== jobId) return;
        this.retryingJobs.add(jobId);
        this.renderJobs();
        try {
          await this.retryGenerationJob(job);
        } finally {
          this.retryingJobs.delete(jobId);
          this.renderJobs();
        }
        return;
      }
      const cancel = event.target.closest("[data-cancel-job]");
      if (cancel) {
        const jobId = cancel.dataset.cancelJob;
        if (this.cancelingJobs.has(jobId)) return;
        const job = this.jobs.find((entry) => entry.id === jobId)
          || this.workspaceJobList(this.activeWorkspace?.id).find((entry) => String(entry.id) === String(jobId));
        if (!job || job.id !== jobId) return;
        this.cancelingJobs.add(jobId);
        UI.toast("任务已取消，可立即开始新的生成", "success");
        void this.cancelGenerationJob(job).finally(() => {
          this.cancelingJobs.delete(jobId);
        });
        return;
      }
      const tile = event.target.closest("[data-item-id]");
      if (!tile || tile.disabled) return;
      const job = this.jobs.find((entry) => entry.id === tile.dataset.jobId);
      const item = job?.items.find((entry) => entry.id === tile.dataset.itemId);
      if (job && item) this.showDetail(job, item);
    },

  });
})();
