"""Read-only Temporal workflow and activity to fetch an OpenStack noVNC console URL."""

import asyncio
from datetime import timedelta
from urllib.parse import parse_qs, urlsplit, urlunsplit

from temporalio import activity, workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ApplicationError


def _extract_token(query: str) -> str:
    params = parse_qs(query, keep_blank_values=False)
    if params.get("token"):
        return params["token"][0]
    for nested_path in params.get("path", []):
        nested_query = nested_path.split("?", 1)[-1] if "?" in nested_path else nested_path.lstrip("?")
        nested = parse_qs(nested_query, keep_blank_values=False)
        if nested.get("token"):
            return nested["token"][0]
    return ""


def _rewrite_novnc_url(raw_url: str, local_host: str = "localhost:56080") -> tuple[str, str]:
    parts = urlsplit(raw_url)
    path = parts.path or "/vnc_auto.html"
    rewritten = urlunsplit(("http", local_host, path, parts.query, parts.fragment))
    return rewritten, _extract_token(parts.query)


def _fetch_openstack_console_sync(slice_id: int, node_id: str) -> dict[str, str]:
    # Lazy imports keep Temporal's workflow sandbox free of HTTP/subprocess modules.
    from . import client, resources
    from .errors import NonRetryableError

    project_id = resources.find_project(slice_id)
    if project_id is None:
        raise NonRetryableError("PROJECT_MISSING", resources.project_name(slice_id))

    server = resources.find_server(project_id, node_id)
    if server is None:
        raise NonRetryableError("SERVER_MISSING", resources.server_name(node_id))

    server_id = str(server["id"])
    response = client.post(
        "compute",
        f"/servers/{server_id}/remote-consoles",
        {"remote_console": {"protocol": "vnc", "type": "novnc"}},
        project_id=project_id,
        expected=(200, 400, 404, 405, 406),
    )
    if response.status_code == 200:
        raw_url = str((response.json().get("remote_console") or {}).get("url") or "")
    else:
        legacy = client.post(
            "compute",
            f"/servers/{server_id}/action",
            {"os-getVNCConsole": {"type": "novnc"}},
            project_id=project_id,
            headers={"OpenStack-API-Version": "compute 2.1"},
            expected=(200,),
        )
        raw_url = str((legacy.json().get("console") or {}).get("url") or "")

    if not raw_url:
        raise NonRetryableError("CONSOLE_URL_MISSING", server_id)

    local_url, token = _rewrite_novnc_url(raw_url)
    return {
        "url": local_url,
        "raw_url": raw_url,
        "token": token,
        "server_id": server_id,
    }


@activity.defn(name="get_openstack_console")
async def get_openstack_console(slice_id: int, node_id: str) -> dict[str, str]:
    """Request a fresh Nova noVNC console URL/token for a slice VM."""
    from .errors import NonRetryableError, RetryableError

    try:
        return await asyncio.to_thread(_fetch_openstack_console_sync, slice_id, node_id)
    except RetryableError as exc:
        raise ApplicationError(str(exc), type=exc.code, non_retryable=False) from exc
    except NonRetryableError as exc:
        raise ApplicationError(str(exc), type=exc.code, non_retryable=True) from exc


@workflow.defn(name="OpenStackConsoleWorkflow")
class OpenStackConsoleWorkflow:
    @workflow.run
    async def run(self, slice_id: int, node_id: str) -> dict[str, str]:
        return await workflow.execute_activity(
            "get_openstack_console",
            args=[slice_id, node_id],
            start_to_close_timeout=timedelta(seconds=25),
            retry_policy=RetryPolicy(
                maximum_attempts=2,
                initial_interval=timedelta(seconds=1),
                maximum_interval=timedelta(seconds=3),
            ),
        )
