import { commandSkillBackendFromPath } from "../../../../../assets/harness/skill-path.js";
import { getMainPaneRef, readMainComposerState } from "../core/pane-registry";
import { compareInlineAtoms } from "./composer-rules";
import { formatFileMentionToken, parseEditableFileMentionPath } from "../../../../../assets/harness/features/composer/file-mentions.js";
import { formatInlineQuoteToken, isInlineQuoteCandidate } from "../../../../../assets/harness/features/quotes/model.js";

export function composerPrompt(
  text: any = getMainPaneRef("prompt")?.value || "",
  skills: any = readMainComposerState().selectedSkills,
  goalMode: any = false,
  fileMentions: any = [],
  inlineQuotes: any = [],
  inlineRangeSink: any = null,
  fileMentionRangeSink: any = null,
  options: { readonly allowAbsoluteFileMentions?: boolean } | null = null,
): any {
  const allowAbsoluteFileMentions = options?.allowAbsoluteFileMentions === true;
  const body: any = String(text ?? "").replace(/\r\n?/g, "\n");
  // 对齐 Codex App preserveUnresolvedSkillMentions=false：发送序列化自动剥离失效/无路径 Skill（path === ""），草稿文档仍保留。
  // 第 4/5 参数 fileMentions / inlineQuotes 默认 [] 以保持纯函数向后兼容，绝不隐式读取主面板全局状态污染侧边会话与单测。
  // 每个有效内联 Skill / 文件提及 / 行内短引用按 (offset, order, kindOrder, index) 升序原位插入，正文中手写的同名标记仍保留原位。
  const ordered: any = [];
  for (const [index, skill] of (skills || []).entries()) {
    if (!skill?.name || (skill.path !== undefined && !String(skill.path).trim())) continue;
    ordered.push({
      kind: "skill",
      kindOrder: 0,
      item: skill,
      index,
      order: Number.isFinite(skill._order) ? skill._order : null,
      offset: Math.min(body.length, Math.max(0, Number.isFinite(skill._offset) ? skill._offset : 0)),
    });
  }
  for (const [index, mention] of (fileMentions || []).entries()) {
    const parsedMention = parseEditableFileMentionPath(mention?.path || "", { allowAbsolute: allowAbsoluteFileMentions });
    if (!parsedMention.path) continue;
    ordered.push({
      kind: "fileMention",
      kindOrder: 1,
      item: {
        ...mention,
        path: parsedMention.path,
        isDir: mention?.isDir === true || mention?.isDirHint === true || parsedMention.isDirHint,
        ...(parsedMention.isAbsolute ? { isAbsolute: true } : {}),
      },
      index,
      order: Number.isFinite(mention?._order) ? mention._order : null,
      offset: Math.min(body.length, Math.max(0, Number.isFinite(mention?._offset) ? mention._offset : 0)),
    });
  }
  for (const [index, quote] of (inlineQuotes || []).entries()) {
    if (!quote || !isInlineQuoteCandidate(quote)) continue;
    ordered.push({
      kind: "inlineQuote",
      kindOrder: 2,
      item: quote,
      index,
      order: Number.isFinite(quote?._order) ? quote._order : null,
      offset: Math.min(body.length, Math.max(0, Number.isFinite(quote?._offset) ? quote._offset : 0)),
    });
  }
  ordered.sort(compareInlineAtoms);
  const countCodePoints = (value: any) => [...String(value || "")].length;
  let result: any = "",
    cursor: any = 0,
    resultCodePoints: any = 0,
    prevAtomEndOffset: any = -1,
    prevAtomKind: any = "";
  const rawInlineRanges: any = [];
  const rawFileMentionRanges: any = [];
  const appendSegment = (segment: any) => {
    if (!segment) return;
    result += segment;
    resultCodePoints += countCodePoints(segment);
  };
  for (const entry of ordered) {
    const { offset } = entry;
    const between: any = body.slice(cursor, offset);
    if (between) {
      appendSegment(between);
      prevAtomKind = "";
    }
    if (entry.kind === "inlineQuote") {
      const token: any = formatInlineQuoteToken(entry.item);
      if (!token) {
        cursor = offset;
        continue;
      }
      const isCornerQuote: any = token.startsWith("「") && token.endsWith("」");
      const prevChar: any = result ? result[result.length - 1] : "";
      const nextChar: any = offset < body.length ? body[offset] : "";
      // 若紧接在 @file / $skill 之后，必须补 1 个空格避免中文直角引号粘连进前序路径或技能词界；
      // 代码反引号与双引号在紧邻字母/数字/汉字/反引号/双引号时补空格保持 CommonMark 清晰边界；
      // 普通中文 `「...」` 在正文文字间保持自然紧贴不强加空格。
      if (
        result &&
        !/\s$/.test(result) &&
        ((prevAtomEndOffset === offset && (prevAtomKind === "skill" || prevAtomKind === "fileMention")) ||
          (!isCornerQuote && prevChar && /[\p{L}\p{N}_`"]/u.test(prevChar)))
      ) {
        appendSegment(" ");
      }
      const startCp = resultCodePoints;
      appendSegment(token);
      const endCp = resultCodePoints;
      rawInlineRanges.push({ quote: entry.item, rawStart: startCp, rawEnd: endCp });
      // 直角引号「...」紧邻手打 `@path` 时同样补 1 个空格（`」` 不在允许左边界集合内），避免前后端失配；
      // 代码反引号与双引号紧邻字母/数字/汉字/反引号/双引号/@ 时同样补空格保持词界清晰。
      if (nextChar && (nextChar === "@" || (!isCornerQuote && /[\p{L}\p{N}_`"]/u.test(nextChar)))) {
        appendSegment(" ");
      }
      prevAtomEndOffset = offset;
      prevAtomKind = "inlineQuote";
    } else {
      if (result && !/\s$/.test(result)) appendSegment(" ");
      if (entry.kind === "fileMention") {
        const mentionStart: any = result.length;
        const mentionStartCp = resultCodePoints;
        appendSegment(formatFileMentionToken(entry.item.path, entry.item.isDir, { allowAbsolute: allowAbsoluteFileMentions }));
        const mentionEnd: any = result.length;
        const mentionEndCp = resultCodePoints;
        if (Array.isArray(fileMentionRangeSink)) {
          rawFileMentionRanges.push({
            item: entry.item,
            sourceIndex: entry.index,
            rawStart: mentionStart,
            rawEnd: mentionEnd,
            rawStartCp: mentionStartCp,
            rawEndCp: mentionEndCp,
          });
        }
      } else {
        const skill: any = entry.item;
        // 用户要求全实例统一行内 Skill 标签，同时保持后端原生协议：
        // Claude / Antigravity 命令型 Skill 序列化为原生 `/command`，Codex 文件型 Skill 保留 `$name` / `[$name](path)`。
        const rawPath: any = String(skill.path || "").trim();
        const cmdBackend: any = commandSkillBackendFromPath(rawPath);
        if (cmdBackend || skill.backend === "claude" || skill.backend === "antigravity") {
          appendSegment(`/${skill.command || skill.name}`);
        } else {
          appendSegment(goalMode ? `[$${skill.name}](${skill.path})` : `$${skill.name}`);
        }
      }
      if (offset < body.length && !/\s/.test(body[offset])) appendSegment(" ");
      prevAtomEndOffset = offset;
      prevAtomKind = entry.kind;
    }
    cursor = offset;
  }
  appendSegment(body.slice(cursor));
  const trimmedStart: any = result.trimStart();
  const leadingTrimmed = resultCodePoints - countCodePoints(trimmedStart);
  const leadingTrimmedUtf16 = result.length - trimmedStart.length;
  const prompt: any = trimmedStart.trimEnd();
  if (Array.isArray(inlineRangeSink) && rawInlineRanges.length) {
    for (const { quote, rawStart, rawEnd } of rawInlineRanges) {
      inlineRangeSink.push({
        ...quote,
        placement: "inline",
        promptRange: [rawStart - leadingTrimmed, rawEnd - leadingTrimmed],
      });
    }
  }
  if (Array.isArray(fileMentionRangeSink) && rawFileMentionRanges.length) {
    for (const { item, sourceIndex, rawStart, rawEnd, rawStartCp, rawEndCp } of rawFileMentionRanges) {
      fileMentionRangeSink.push({
        item,
        sourceIndex,
        start: Math.max(0, rawStart - leadingTrimmedUtf16),
        end: Math.max(0, rawEnd - leadingTrimmedUtf16),
        promptRange: [Math.max(0, rawStartCp - leadingTrimmed), Math.max(0, rawEndCp - leadingTrimmed)],
      });
    }
  }
  return prompt;
}

export function serializeComposerPromptParts(
  text: any = getMainPaneRef("prompt")?.value || "",
  skills: any = readMainComposerState().selectedSkills,
  goalMode: any = false,
  fileMentions: any = [],
  inlineQuotes: any = [],
  options: { readonly allowAbsoluteFileMentions?: boolean } | null = null,
): any {
  const inlineQuotesWithRanges: any = [];
  const fileMentionsWithRanges: any = [];
  const prompt: any = composerPrompt(text, skills, goalMode, fileMentions, inlineQuotes, inlineQuotesWithRanges, fileMentionsWithRanges, options);
  return { prompt, inlineQuotesWithRanges, fileMentionsWithRanges };
}
