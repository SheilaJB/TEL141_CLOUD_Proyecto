"""
config.py — Configuración y Políticas de Rutas del API Gateway
"""
import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Optional, Set

# Clave pública para verificación de JWT RS256
def load_public_key() -> str:
    path_str = os.getenv("JWT_PUBLIC_KEY_PATH")
    search_paths = []
    if path_str:
        search_paths.append(Path(path_str))
    search_paths.append(Path("keys/jwt-public.pem"))
    search_paths.append(Path("/run/edge-keys/jwt-public.pem"))
    search_paths.append(Path("../keys/jwt-public.pem"))
    search_paths.append(Path("../Auth - API GW/keys/jwt-public.pem"))
    search_paths.append(Path("C:/Users/Luis/Documents/Proy CLOUD Auth - API GW/keys/jwt-public.pem"))

    for p in search_paths:
        if p.exists() and p.is_file():
            return p.read_text(encoding="utf-8")
    return ""


# Token de servicio interno: sin valor por defecto. El gateway falla al arrancar
# si no está configurado (ver app.main.lifespan).
INTERNAL_SERVICE_TOKEN = (
    os.getenv("ORCHESTRATOR_INTERNAL_SERVICE_TOKEN")
    or os.getenv("INTERNAL_SERVICE_TOKEN")
    or ""
).strip()


def _cors_origins() -> list[str]:
    """Orígenes permitidos para CORS (vacío = solo same-origin)."""
    raw = os.getenv("CORS_ORIGINS", "").strip()
    if not raw:
        return []
    if raw.startswith("["):
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            return []
        return [str(origin).strip() for origin in parsed if str(origin).strip()]
    return [origin.strip() for origin in raw.split(",") if origin.strip()]


CORS_ORIGINS = _cors_origins()

# -----------------------------------------------------------------------------
# Lista blanca del perímetro: lo que no empiece por estos prefijos es 404.
# El frontend solo consume /auth, /cruds y /slices a través del gateway.
# -----------------------------------------------------------------------------
ALLOWED_PREFIXES: tuple[str, ...] = ("/auth", "/cruds", "/slices")


def is_allowed_path(path: str) -> bool:
    return any(
        path == prefix or path.startswith(f"{prefix}/")
        for prefix in ALLOWED_PREFIXES
    )


def normalize_path(raw: str) -> str | None:
    """Ruta canónica para política y proxy; rechaza dot-segments y caracteres raros."""
    if "\\" in raw or "\x00" in raw:
        return None
    segments = [segment for segment in raw.split("/") if segment]
    if any(segment in {".", ".."} for segment in segments):
        return None
    return "/" + "/".join(segments)

# Mapeo de URLs base de microservicios internos
UPSTREAMS = {
    "auth": os.getenv("AUTH_URL", "http://auth:8000"),
    "slices": os.getenv("ORCHESTRATOR_SLICE_MANAGER_URL", os.getenv("SLICE_MANAGER_URL", "http://slice-manager:8000")),
    "cruds": os.getenv("CRUDS_URL", "http://crud-service:8001"),
    "image": os.getenv("IMAGE_MANAGER_URL", "http://imagemanager:8000"),
}

MAX_BODY_SIZE = 2 * 1024 * 1024  # 2MB límite para buffer en RAM; mayor a esto o multipart usa streaming directo


# -----------------------------------------------------------------------------
# Matriz de Políticas RBAC (Control de Acceso Perimetral)
# -----------------------------------------------------------------------------
@dataclass(frozen=True)
class RoutePolicy:
    public: bool
    roles: frozenset[str] = frozenset()


PUBLIC = RoutePolicy(public=True)
ALL_ROLES = frozenset({"consumidor", "operador", "admin"})
AUTHENTICATED = RoutePolicy(public=False, roles=ALL_ROLES)
CONSUMERS_AND_OPERATORS = RoutePolicy(public=False, roles=ALL_ROLES)
OPERATORS = RoutePolicy(public=False, roles=frozenset({"operador"}))
OPERATORS_AND_ADMINS = RoutePolicy(public=False, roles=frozenset({"operador", "admin"}))
ADMIN = RoutePolicy(public=False, roles=frozenset({"admin"}))


def get_route_policy(path: str, method: str) -> Optional[RoutePolicy]:
    # Perímetro: fuera de la lista blanca no hay política (el dispatcher responde 404).
    if not is_allowed_path(path):
        return None

    # Rutas públicas (login, refresh, logout, monitoreo)
    if path in {
        "/auth/login", "/auth/refresh", "/auth/logout",
        "/login", "/refresh", "/logout",
        "/health", "/healthz"
    }:
        return PUBLIC

    # Rutas de perfil y verificación de Auth
    if path in {"/auth/me", "/auth/verify", "/verify"}:
        return AUTHENTICATED

    # Administración de usuarios en Auth
    if path in {"/auth/usuarios", "/auth/register"} and method == "POST":
        return ADMIN
    if path.startswith("/auth/usuarios/") and method == "PATCH":
        return ADMIN
    if path == "/auth/users" and method == "GET":
        return OPERATORS_AND_ADMINS

    # Zonas de disponibilidad (Admin) en Slice Manager
    if path == "/slices/zones" or path.startswith("/slices/zones/"):
        return ADMIN if method in {"POST", "PATCH"} else RoutePolicy(public=False)

    # Gestión de imágenes (solo Admin) en Slice Manager
    if path == "/slices/images" or path.startswith("/slices/images/"):
        return ADMIN

    # Slices - Aprobación de despliegues (AUTHENTICATION.rst / SLICE_API.rst)
    if method == "POST" and "/deployments/" in path and path.endswith("/approve"):
        return OPERATORS_AND_ADMINS
    if path == "/slices/aprobaciones" or path.startswith("/slices/aprobaciones/"):
        return OPERATORS
    if path == "/slices" or path.startswith("/slices/"):
        return CONSUMERS_AND_OPERATORS

    # CRUDs / Query Service
    if path == "/cruds/monitoring" or path.startswith("/cruds/monitoring/"):
        return ADMIN if method == "GET" else RoutePolicy(public=False)
    if path == "/cruds" or path.startswith("/cruds/"):
        if method == "GET":
            return AUTHENTICATED
        if method in {"POST", "PUT", "PATCH", "DELETE"}:
            return ADMIN
        return RoutePolicy(public=False)

    # Cualquier otra ruta de la lista blanca requiere autenticación.
    return AUTHENTICATED
