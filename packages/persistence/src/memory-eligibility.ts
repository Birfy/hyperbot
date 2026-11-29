const durable = /^(?:I (?:always |generally |usually )?(?:prefer|like|avoid|use)\b|my (?:default|usual|preferred)\b|我(?:平时|通常|一直|一般|默认|向来|一贯)?(?:偏好|更喜欢|喜欢|习惯|优先用|默认用))/iu;
const sensitive = /(?:api[ _-]?key|secret|password|passphrase|access[ _-]?token|private[ _-]?key|验证码|密钥|密码|令牌|\b(?:gh[pousr]_|sk-|ak_)[\w-]{8,}|[\p{L}\p{N}_-]{40,}|\x60{3})/iu;

export function eligibleStatements(message: string): string[] {
  if (message.length > 2_000 || sensitive.test(message) || /\[HX-/i.test(message)) return [];
  return message.split(/(?<=[。！？.!?])(?:\s+|(?=[\p{Script=Han}]))|\r?\n/u).map((text) => text.trim())
    .filter((text) => text.length <= 400 && durable.test(text) && !/[?？]/u.test(text)).slice(0, 5);
}
