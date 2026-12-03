"""Admin API endpoints for platform public security rules (Option C)."""

import ipaddress
from typing import Annotated, Any, Literal

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field, model_validator

from slice_manager.app.api.dependencies import get_pool

router = APIRouter(tags=["Reglas de Seguridad"])

RuleDirection = Literal["ingress", "egress"]
RuleProtocol = Literal["tcp", "udp", "icmp"]
_MAX_PORT_SPAN = 16

_SECURITY_TABLE_DDL = """
CREATE TABLE IF NOT EXISTS slices.security_rule (
    id              SERIAL PRIMARY KEY,
    nombre          TEXT NOT NULL,
    direction       TEXT NOT NULL DEFAULT 'ingress' CHECK (direction IN ('ingress', 'egress')),
    protocol        TEXT NOT NULL CHECK (protocol IN ('tcp', 'udp', 'icmp')),
    port_min        INTEGER CHECK (port_min BETWEEN 1 AND 65535),
    port_max        INTEGER CHECK (port_max BETWEEN 1 AND 65535),
    remote_cidr     CIDR NOT NULL DEFAULT '0.0.0.0/0',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT chk_security_rule_ports CHECK (
        (protocol = 'icmp' AND port_min IS NULL AND port_max IS NULL)
        OR (protocol IN ('tcp', 'udp') AND port_min IS NOT NULL AND port_max IS NOT NULL AND port_max >= port_min)
    )
)
"""

_DEFAULT_RULES = [
    ("SSH acceso remoto", "ingress", "tcp", 22, 22, "0.0.0.0/0", True),
    ("ICMP diagnóstico", "ingress", "icmp", None, None, "0.0.0.0/0", True),
    ("HTTP web", "ingress", "tcp", 80, 80, "0.0.0.0/0", False),
]


def _require_admin(request: Request) -> None:
    if getattr(request.state, "user_role", None) != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Solo el rol ADMIN puede gestionar reglas de seguridad",
        )


def _normalize_cidr(raw: str) -> str:
    try:
        net = ipaddress.ip_network(raw.strip(), strict=False)
    except ValueError as exc:
        raise ValueError("CIDR IPv4 inválido (ej. 0.0.0.0/0 o 10.60.5.0/24)") from exc
    if net.version != 4:
        raise ValueError("Solo se admiten prefijos IPv4")
    return str(net)


def _validate_rule_fields(
    protocol: str,
    port_min: int | None,
    port_max: int | None,
    remote_cidr: str,
) -> tuple[int | None, int | None, str]:
    cidr = _normalize_cidr(remote_cidr)
    if protocol == "icmp":
        return None, None, cidr
    if port_min is None:
        raise ValueError("port_min es obligatorio para TCP/UDP")
    pmin = int(port_min)
    pmax = int(port_max if port_max is not None else pmin)
    if not (1 <= pmin <= 65535 and 1 <= pmax <= 65535) or pmax < pmin:
        raise ValueError("Rango de puertos inválido (1..65535)")
    if (pmax - pmin) > _MAX_PORT_SPAN:
        raise ValueError(f"El rango máximo permitido por regla es de {_MAX_PORT_SPAN + 1} puertos")
    return pmin, pmax, cidr


async def ensure_security_table(pool: asyncpg.Pool) -> bool:
    async with pool.acquire() as conn:
        exists = await conn.fetchval(
            "SELECT to_regclass('slices.security_rule') IS NOT NULL"
        )
        if exists:
            return True
        try:
            async with conn.transaction():
                await conn.execute(_SECURITY_TABLE_DDL)
                for row in _DEFAULT_RULES:
                    await conn.execute(
                        """
                        INSERT INTO slices.security_rule
                            (nombre, direction, protocol, port_min, port_max, remote_cidr, enabled)
                        VALUES ($1, $2, $3, $4, $5, $6::cidr, $7)
                        """,
                        *row,
                    )
            return True
        except asyncpg.InsufficientPrivilegeError:
            return False


async def list_active_security_rules(pool: asyncpg.Pool) -> list[dict[str, Any]]:
    if not await ensure_security_table(pool):
        return [
            {
                "id": idx,
                "nombre": r[0],
                "direction": r[1],
                "protocol": r[2],
                "port_min": r[3],
                "port_max": r[4],
                "remote_cidr": r[5],
                "enabled": r[6],
            }
            for idx, r in enumerate(_DEFAULT_RULES, start=1)
            if r[6]
        ]
    rows = await pool.fetch(
        """
        SELECT id, nombre, direction, protocol, port_min, port_max,
               text(remote_cidr) AS remote_cidr, enabled
        FROM slices.security_rule
        WHERE enabled = TRUE
        ORDER BY id ASC
        """
    )
    return [dict(r) for r in rows]


class SecurityRuleCreateRequest(BaseModel):
    nombre: str = Field(min_length=2, max_length=80)
    direction: RuleDirection = "ingress"
    protocol: RuleProtocol
    port_min: int | None = Field(default=None, ge=1, le=65535)
    port_max: int | None = Field(default=None, ge=1, le=65535)
    remote_cidr: str = "0.0.0.0/0"
    enabled: bool = True

    @model_validator(mode="after")
    def _validate(self) -> "SecurityRuleCreateRequest":
        pmin, pmax, cidr = _validate_rule_fields(
            self.protocol, self.port_min, self.port_max, self.remote_cidr
        )
        self.port_min = pmin
        self.port_max = pmax
        self.remote_cidr = cidr
        self.nombre = self.nombre.strip()
        return self


class SecurityRuleUpdateRequest(BaseModel):
    nombre: str | None = Field(default=None, min_length=2, max_length=80)
    direction: RuleDirection | None = None
    protocol: RuleProtocol | None = None
    port_min: int | None = Field(default=None, ge=1, le=65535)
    port_max: int | None = Field(default=None, ge=1, le=65535)
    remote_cidr: str | None = None
    enabled: bool | None = None


@router.get("/slices/security-rules")
async def list_security_rules(
    request: Request,
    pool: Annotated[asyncpg.Pool, Depends(get_pool)],
) -> dict[str, Any]:
    _require_admin(request)
    await ensure_security_table(pool)
    rows = await pool.fetch(
        """
        SELECT id, nombre, direction, protocol, port_min, port_max,
               text(remote_cidr) AS remote_cidr, enabled, created_at
        FROM slices.security_rule
        ORDER BY id ASC
        """
    )
    return {"rules": [dict(r) for r in rows]}


@router.post("/slices/security-rules", status_code=status.HTTP_201_CREATED)
async def create_security_rule(
    body: SecurityRuleCreateRequest,
    request: Request,
    pool: Annotated[asyncpg.Pool, Depends(get_pool)],
) -> dict[str, Any]:
    _require_admin(request)
    await ensure_security_table(pool)
    row = await pool.fetchrow(
        """
        INSERT INTO slices.security_rule
            (nombre, direction, protocol, port_min, port_max, remote_cidr, enabled)
        VALUES ($1, $2, $3, $4, $5, $6::cidr, $7)
        RETURNING id, nombre, direction, protocol, port_min, port_max,
                  text(remote_cidr) AS remote_cidr, enabled, created_at
        """,
        body.nombre,
        body.direction,
        body.protocol,
        body.port_min,
        body.port_max,
        body.remote_cidr,
        body.enabled,
    )
    return dict(row)


@router.patch("/slices/security-rules/{rule_id}")
async def update_security_rule(
    rule_id: int,
    body: SecurityRuleUpdateRequest,
    request: Request,
    pool: Annotated[asyncpg.Pool, Depends(get_pool)],
) -> dict[str, Any]:
    _require_admin(request)
    await ensure_security_table(pool)
    current = await pool.fetchrow(
        """
        SELECT id, nombre, direction, protocol, port_min, port_max,
               text(remote_cidr) AS remote_cidr, enabled
        FROM slices.security_rule
        WHERE id = $1
        """,
        rule_id,
    )
    if current is None:
        raise HTTPException(status_code=404, detail="Regla de seguridad no encontrada")

    nombre = body.nombre.strip() if body.nombre is not None else current["nombre"]
    direction = body.direction or current["direction"]
    protocol = body.protocol or current["protocol"]
    raw_min = body.port_min if body.port_min is not None else current["port_min"]
    raw_max = body.port_max if body.port_max is not None else current["port_max"]
    if body.port_min is not None and body.port_max is None:
        raw_max = body.port_min
    raw_cidr = body.remote_cidr if body.remote_cidr is not None else current["remote_cidr"]
    enabled = body.enabled if body.enabled is not None else current["enabled"]

    try:
        pmin, pmax, cidr = _validate_rule_fields(protocol, raw_min, raw_max, raw_cidr)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    row = await pool.fetchrow(
        """
        UPDATE slices.security_rule
        SET nombre = $2,
            direction = $3,
            protocol = $4,
            port_min = $5,
            port_max = $6,
            remote_cidr = $7::cidr,
            enabled = $8
        WHERE id = $1
        RETURNING id, nombre, direction, protocol, port_min, port_max,
                  text(remote_cidr) AS remote_cidr, enabled, created_at
        """,
        rule_id,
        nombre,
        direction,
        protocol,
        pmin,
        pmax,
        cidr,
        enabled,
    )
    return dict(row)


@router.delete("/slices/security-rules/{rule_id}")
async def delete_security_rule(
    rule_id: int,
    request: Request,
    pool: Annotated[asyncpg.Pool, Depends(get_pool)],
) -> dict[str, Any]:
    _require_admin(request)
    await ensure_security_table(pool)
    row = await pool.fetchrow(
        "DELETE FROM slices.security_rule WHERE id = $1 RETURNING id, nombre",
        rule_id,
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Regla de seguridad no encontrada")
    return {"deleted_id": row["id"], "nombre": row["nombre"]}
