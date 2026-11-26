function problemText(problems) {
  return (Array.isArray(problems) ? problems : [])
    .map((problem) => String(problem?.message || "").trim())
    .filter(Boolean)
    .slice(0, 4)
    .join("；");
}

// 网关是最后一道闸门：旧页面、直接 API 和缓存模型列表都可能提交当前不可用的工作流。
// 这里只返回可序列化的问题描述，由 server 转成 409，避免把原始 ComfyUI 校验错误丢给用户。
export function workflowAvailabilityProblem(setup, entry, { mode = "", allowUnavailable = false } = {}) {
  if (allowUnavailable || !entry || typeof setup?.workflowStatus !== "function") return null;
  const status = setup.workflowStatus(entry.id) || {};
  if (status.checking === true) {
    const detail = problemText(status.problems) || "正在扫描 ComfyUI 模型与节点";
    return {
      code: "workflow_checking",
      message: `模型 ${entry.name || entry.id} 正在检查可用性：${detail}。请稍候或重新扫描后再试。`,
      details: { workflowId: entry.id, checking: true, problems: status.problems || [] },
    };
  }
  if (status.available === false) {
    const detail = problemText(status.problems);
    // 两类缺口给两条不同的路：资源缺口装得上；平台缺口装上也跑不了，
    // 只能换权重变体或换执行端 —— 这是 ADR 0002 要求的文案分叉。
    const kind = status.kind || "";
    if (kind === "internal") {
      // 内部工具（3D 场景链的接缝修复这类）缺的东西没有可安装来源：
      // 让用户「去资源中心补齐」就是一条走到头的死路，只能如实说它没有用户入口。
      return {
        code: "workflow_internal",
        message: `工作流 ${entry.name || entry.id} 是内部工具：${detail || "它依赖的内部节点尚未实现"}。它没有面向用户的入口，缺的项也没有可安装来源，装不上，不是让你去补装。`,
        details: { workflowId: entry.id, kind, action: null, problems: status.problems || [] },
      };
    }
    if (kind === "platform-gap") {
      return {
        code: "workflow_platform_gap",
        message: `模型 ${entry.name || entry.id} 在这台执行端上跑不了：${detail || "该工作流的平台需求与执行端不匹配"}。装资源不会改变这一点，请换用对应的权重变体，或换一台匹配的执行端。`,
        details: { workflowId: entry.id, kind, action: "switch-backend", problems: status.problems || [] },
      };
    }
    if (kind === "restart-needed") {
      return {
        code: "workflow_restart_needed",
        message: `模型 ${entry.name || entry.id} 的资源已在本机，但 ComfyUI 尚未加载：${detail || "重启 ComfyUI 后生效"}。请重启执行端后再试。`,
        details: { workflowId: entry.id, kind, action: "restart-comfy", problems: status.problems || [] },
      };
    }
    return {
      code: "workflow_unavailable",
      message: `模型 ${entry.name || entry.id} 当前不可用：${detail || "工作流所需的模型或节点尚未就绪"}。请在资源中心补齐缺失项，或重新扫描后再试。`,
      details: { workflowId: entry.id, kind: kind || "resource-gap", action: "install-resources", problems: status.problems || [] },
    };
  }
  const variant = mode ? status.variants?.[mode] : null;
  if (variant && variant.available === false) {
    const detail = problemText(variant.problems) || "该功能所需的模型或节点尚未就绪";
    return {
      code: "workflow_mode_unavailable",
      message: `模型 ${entry.name || entry.id} 的「${mode}」功能当前不可用：${detail}。请在资源中心补齐缺失项，或重新扫描后再试。`,
      details: { workflowId: entry.id, mode, problems: variant.problems || [] },
    };
  }
  return null;
}
