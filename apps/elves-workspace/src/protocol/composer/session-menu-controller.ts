// 可实例化会话输入区菜单与浮层控制器（SessionMenuController）：
// 统一承载主会话与侧边会话面板的模型菜单、斜杠/Skill 菜单、`+` 添加菜单、
// overlay-coordinator 浮层归属注册与 Esc/焦点收起逻辑。

export function buildLiveTriggerContext(snapshot?: any, readQuery?: any): any {
  if (!snapshot) return { rawQuery: null, promptText: "", boundaryOffsets: null, selection: null };
  return {
    rawQuery: snapshot.collapsed === false ? null : readQuery(snapshot, { minStart: snapshot.minStart }),
    promptText: snapshot.value,
    boundaryOffsets: snapshot.tokenOffsets || null,
    selection: snapshot.selection || null,
  };
}

// 保留原始大小写及原串码元长度（rawLen），避免查询词内部含变长小写化字符（如 `/İopen`）时 tailLen 错位。
export function buildEscapedMenuSuppressionEntry(activeQuery?: any, promptText?: any, scope?: any): any {
  if (!activeQuery) return null;
  const queryRaw: any = String(activeQuery.raw ?? activeQuery.query ?? "");
  const rawLen = 1 + queryRaw.length;
  const textLen: any = String(promptText ?? "").length;
  return {
    reason: "escaped",
    start: activeQuery.start,
    queryRaw,
    rawLen,
    tailLen: Math.max(0, textLen - (activeQuery.start + rawLen)),
    scope,
  };
}
