"""Load an operator-staged Skill using the pinned openJiuwen implementation."""

from pathlib import Path
from tempfile import TemporaryDirectory

from openjiuwen.core.sys_operation import LocalWorkConfig, SysOperation, SysOperationCard
from openjiuwen.harness.rails.skills import SkillUseRail
from openjiuwen.harness.skills.mount import split_skill_front_matter
from openjiuwen.harness.tools import SkillTool


async def load_skill(name: str, markdown: str) -> tuple[str, str]:
    parsed = split_skill_front_matter(markdown)
    metadata = parsed[0] if parsed else {}
    description = metadata.get("description")
    if metadata.get("name") != name or not isinstance(description, str) or not description.strip():
        raise ValueError("Skill metadata must declare its name and a description")

    # The only input available to the native reader is the staged document.
    with TemporaryDirectory(prefix="hyperbot-skill-") as temporary:
        root = Path(temporary).resolve()
        directory = root / name
        directory.mkdir()
        (directory / "SKILL.md").write_text(markdown, encoding="utf-8")
        operations = SysOperation(SysOperationCard(
            id="hyperbot-skill",
            work_config=LocalWorkConfig(sandbox_root=[str(root)], restrict_to_sandbox=True, shell_allowlist=[]),
        ))
        rail = SkillUseRail(str(root), enabled_skills=[name], include_tools=False)
        rail.set_sys_operation(operations)
        await rail.reload_skills()
        items = rail.skills_meta
        if len(items) != 1 or items[0].name != name:
            raise ValueError("Agent Core did not discover the staged Skill")
        reader = SkillTool(operations, rail.get_skills_for_session, language="en")
        result = await reader.invoke({"skill_name": name, "relative_file_path": "SKILL.md"})
        if not result.success:
            raise ValueError("Agent Core could not read the staged Skill")
        return " ".join(items[0].description.split())[:180], result.data["content"]
