"""Extract Bot preferences using Agent Core's native long-term memory extractor."""

from datetime import datetime, timezone
import re

from openjiuwen.core.foundation.llm import Model, ModelClientConfig, ModelRequestConfig, UserMessage
from openjiuwen.core.memory.config.config import MemoryScopeConfig
from openjiuwen.core.memory.process.extract.common import ExtractMemoryParams
from openjiuwen.core.memory.process.extract.long_term_memory_extractor import LongTermMemoryExtractor

EVIDENCE = re.compile(r"\[HX-([1-5])\]\s*$")


async def extract_preferences(request, model_name: str, api_base: str, api_key: str) -> list[int]:
    model = Model(ModelClientConfig(client_id="hyperbot-bot-memory", client_provider="OpenAI", api_key=api_key,
                                    api_base=api_base, verify_ssl=True), ModelRequestConfig(model_name=model_name))
    config = MemoryScopeConfig(
        user_profile_definition="仅提取用户给自己 Bot 的持久输出或工作偏好。排除临时要求、假设和项目事实。"
                                "每项必须在用户画像字符串末尾完整附加原始行的证据编号，例如 [HX-1]。不要凭空生成编号。",
        semantic_memory_definition="无。",
        episodic_memory_definition="无。",
    )
    messages = [UserMessage(content=f"[HX-{number}] {statement}") for number, statement in enumerate(request.statements, 1)]
    params = ExtractMemoryParams("owner", "bot", messages, [], model)
    result = await LongTermMemoryExtractor.extract_long_term_memory(
        params, datetime.now(timezone.utc).isoformat(), config, retries=1)
    profile = result.get("user_profile")
    if not isinstance(profile, list):
        return []
    indices = set()
    for entry in profile:
        matched = EVIDENCE.search(entry) if isinstance(entry, str) else None
        if matched and int(matched[1]) <= len(messages):
            indices.add(int(matched[1]) - 1)
    return sorted(indices)
