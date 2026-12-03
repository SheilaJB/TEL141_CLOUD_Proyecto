"""Internal streaming endpoint so adapter workers fetch staged uploaded images."""

import re
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse

from slice_manager.app.api.dependencies import require_internal_service

STAGING_DIR = Path("/tmp/cloud-image-staging")
_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{8,80}$")

router = APIRouter(dependencies=[Depends(require_internal_service)])


@router.get("/images/staging/{token}")
async def download_staged_image(token: str) -> FileResponse:
    if not _TOKEN_RE.match(token):
        raise HTTPException(status_code=400, detail="Invalid staging token")
    path = STAGING_DIR / f"{token}.img"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Staged image not found")
    return FileResponse(path, media_type="application/octet-stream")
