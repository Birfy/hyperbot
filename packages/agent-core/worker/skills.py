"""Load an operator-staged Skill using the pinned openJiuwen implementation."""

from pathlib import Path
from tempfile import TemporaryDirectory

from openjiuwen.core.sys_operation import LocalWorkConfig, SysOperation, SysOperationCard
from openjiuwen.harness.rails.skills import SkillUseRail
from openjiuwen.harness.skills.mount import split_skill_front_matter
from openjiuwen.harness.tools import SkillTool


async def load_skill(name, markdown, resources):
    parsed = split_skill_front_matter(markdown)
    metadata = parsed[0] if parsed else {}
    description = metadata.get("description")
    if metadata.get("name") != name or not isinstance(description, str) or not description.strip():
        raise ValueError("Skill metadata must declare its name and a description")

    # The native reader sees only the operator's staged files.
    with TemporaryDirectory(prefix="hyperbot-skill-") as temporary:
        root = Path(temporary).resolve()
        directory = root / name
        directory.mkdir()
        (directory / "SKILL.md").write_text(markdown, encoding="utf-8")
        paths = {resource.path.lower() for resource in resources}
        if len(paths) != len(resources) or any(
                parent.as_posix() in paths for path in paths for parent in Path(path).parents):
            raise ValueError("Skill resources must have distinct file paths")
        for resource in resources:
            path = directory / resource.path
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(resource.content, encoding="utf-8")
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
        reply = {"description": " ".join(items[0].description.split())[:180], "content": result.data["content"]}
        if resources:
            content = []
            for resource in resources:
                item = await reader.invoke({"skill_name": name, "relative_file_path": resource.path})
                if not item.success:
                    raise ValueError("Agent Core could not read a staged Skill resource")
                content.append({"path": resource.path, "content": item.data["skill_content"]})
            reply["resources"] = content
            reply["content"] = (result.data["skill_content"].rstrip() + "\n\nRead an attached Skill resource using its path:\n"
                                + "\n".join(item["path"] for item in content))
        return reply
