"""Extract Bot preferences using Agent Core's native long-term memory extractor."""

from datetime import datetime, timezone
import re

from openjiuwen.core.foundation.llm import ModelClientConfig, ModelRequestConfig, UserMessage
from openjiuwen.core.memory.config.config import MemoryScopeConfig
from openjiuwen.core.memory.process.extract.common import ExtractMemoryParams
from openjiuwen.core.memory.process.extract.long_term_memory_extractor import LongTermMemoryExtractor

from model_budget import HelperBudgetDenied, helper_model

EVIDENCE = re.compile(r"\[HX-(\d+)\]")


async def extract_preferences(request, model_name: str, api_base: str, api_key: str) -> list[int]:
    client_config = ModelClientConfig(client_id="hyperbot-bot-memory", client_provider="OpenAI", api_key=api_key,
                                      api_base=api_base, verify_ssl=True)
    config = MemoryScopeConfig(
        user_profile_definition="长期的输出与工作偏好，例如默认标题、回复格式及工作习惯。"
                                "中文和英文第一人称（我、我的、I、my）都指用户本人。"
                                "只收录用户明确表述的持久偏好，排除临时请求、假设及项目事实。"
                                "每个 user_profile 字符串必须原样保留且只保留对应一行的实际 [HX-n] 标签。"
                                "把该标签附在陈述句后面。没有原始标签的条目不要输出。",
        semantic_memory_definition="无。",
        episodic_memory_definition="无。",
    )
    messages = [UserMessage(content=f"{statement} [HX-{number}]") for number, statement in enumerate(request.statements, 1)]
    async with helper_model(client_config, ModelRequestConfig(model_name=model_name), request.usageHost) as model:
        params = ExtractMemoryParams("owner", "bot", messages, [], model)
        try:
            result = await LongTermMemoryExtractor.extract_long_term_memory(
                params, datetime.now(timezone.utc).isoformat(), config, retries=1)
        except HelperBudgetDenied:
            return []
    profile = result.get("user_profile")
    if not isinstance(profile, list):
        return []
    allowed = {str(index + 1): index for index in range(len(messages))}
    indices = set()
    for entry in profile:
        references = EVIDENCE.findall(entry) if isinstance(entry, str) else []
        if len(references) == 1 and references[0] in allowed:
            indices.add(allowed[references[0]])
    return sorted(indices)
