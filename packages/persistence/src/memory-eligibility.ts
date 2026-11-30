const durable = /^(?:(?:(?:actually|from now on),?\s+)?I (?:always |generally |usually |now )?(?:prefer|like|avoid|use)\b|my (?:default|usual|preferred)\b|(?:(?:以后|从现在起)[，,]?\s*)?我(?:平时|通常|一直|一般|默认|向来|一贯|现在)?(?:偏好|更喜欢|喜欢|习惯|优先用|默认用))/iu;
const sensitive = /(?:api[ _-]?key|secret|password|passphrase|access[ _-]?token|private[ _-]?key|验证码|密钥|密码|令牌|\b(?:gh[pousr]_|sk-|ak_)[\w-]{8,}|[\p{L}\p{N}_-]{40,}|\x60{3})/iu;

export function safeMemoryReviewText(text: string): boolean {
  return !sensitive.test(text) && !/\[HX-/i.test(text);
}

export function eligibleStatements(message: string): string[] {
  if (message.length > 2_000 || !safeMemoryReviewText(message)) return [];
  return message.split(/(?<=[。！？.!?])(?:\s+|(?=[\p{Script=Han}]))|\r?\n/u).map((text) => text.trim())
    .filter((text) => text.length <= 400 && durable.test(text) && !/[?？]/u.test(text)).slice(0, 5);
}
