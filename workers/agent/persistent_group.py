"""Group history port for a single Hyperbot run and its original message cutoff."""

from hashlib import sha256

from openjiuwen.harness.persistent_agent import (
    GroupMessage, GroupMessagesResult, GroupMessageSearchResult, InvocationRef,
)
from openjiuwen.harness.persistent_agent.schema.context import GroupMessageSearchHit


def native_message(message):
    return GroupMessage(
        message_id=message["id"], sender_id=message["authorId"], sender_name=message["authorName"],
        sender_kind="agent" if message["authorKind"] == "bot" else "human", received_at=message["at"],
        text=message["text"], mention_ids=tuple(message["mentionedBotIds"]),
        attachment_refs=tuple(file["id"] for file in message.get("artifacts", ())),
    )


class HostGroupChat:
    def __init__(self, host, group_id):
        self.host = host
        self.group_id = group_id

    async def snapshot(self):
        data = await self.host.call("group")
        if data["groupId"] != self.group_id:
            raise ValueError("Group context does not match the active execution")
        return data

    async def recent_messages(self, execution, cursor=None, limit=20):
        data = await self.snapshot()
        invocation = InvocationRef.from_execution(execution).model_dump()
        cutoff = data["source"]["id"]
        items = data["messages"]
        next_cursor = None
        if cursor == cutoff:
            items = []
        elif cursor is None:
            items = items[-limit:]
        else:
            boundary = next((index for index, item in enumerate(items) if item["id"] == cursor), None)
            if boundary is None:
                return GroupMessagesResult(**invocation, status="incomplete", reason="Cursor is outside this run's group window.")
            items = items[boundary + 1:]
            if len(items) > limit:
                items = items[:limit]
                next_cursor = items[-1]["id"]
        messages = tuple(native_message(item) for item in items)
        return GroupMessagesResult(**invocation, status="found" if messages else "empty", messages=messages,
                                   scanned_through=next_cursor or cutoff, next_cursor=next_cursor)

    async def search_messages(self, execution, query):
        data = await self.snapshot()
        invocation = InvocationRef.from_execution(execution).model_dump()
        if (any(group != self.group_id for group in query.group_ids)
                or any(name.casefold() != data["name"].casefold() for name in query.group_names)
                or any(platform != "hyperbot" for platform in query.platforms)):
            return GroupMessageSearchResult(**invocation, status="forbidden", query_complete=False,
                                            reason="The requested scope is outside this run's group window.")
        terms = tuple(term.casefold() for term in query.search_terms)
        messages = []
        for item in data["messages"]:
            message = native_message(item)
            if query.sender_id and message.sender_id != query.sender_id:
                continue
            if (query.since and message.received_at < query.since) or (query.until and message.received_at > query.until):
                continue
            if terms and not any(term in (message.text or "").casefold() for term in terms):
                continue
            messages.append(message)
        messages.sort(key=lambda message: (-message.received_at.timestamp(), message.message_id))

        key = sha256(f"{execution.request_id}:{query.model_dump_json(exclude={'cursor'})}".encode()).hexdigest()[:24]
        if query.cursor is not None:
            boundary = next((index for index, message in enumerate(messages)
                             if query.cursor == f"{key}:{message.message_id}"), None)
            if boundary is None:
                return GroupMessageSearchResult(**invocation, status="unavailable", query_complete=False,
                                                reason="Search cursor does not match this run and query.")
            messages = messages[boundary + 1:]
        hits = tuple(GroupMessageSearchHit(group_id=self.group_id, group_name=data["name"], platform="hyperbot",
                                          message_ref=message.message_id, message=message) for message in messages[:query.limit])
        if len(messages) > query.limit:
            return GroupMessageSearchResult(**invocation, status="incomplete", hits=hits, query_complete=False,
                                            next_cursor=f"{key}:{hits[-1].message_ref}", reason="More matches remain in this window.")
        return GroupMessageSearchResult(**invocation, status="found" if hits else "empty", hits=hits, query_complete=True)
