-- =========================================================
-- init.sql — Orquestador de slices TEL141
-- DB cloud_g3: schemas "auth" y "slices"
-- =========================================================

CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS slices;

-- SCHEMA: auth
-- USE `auth`;

CREATE TABLE auth.rol (
    id                          SERIAL PRIMARY KEY,
    nombre                      TEXT NOT NULL UNIQUE,          -- p.ej. 'consumidor', 'operador', 'admin'
    descripcion                 TEXT
);

INSERT INTO auth.rol (nombre, descripcion) VALUES
    ('consumidor', 'Usuario que consume recursos de la nube'),
    ('operador', 'Usuario que opera plataforma y gestiona usuarios'),
    ('admin', 'Usuario que administra infraestructura y supervisa estado global');

CREATE TABLE auth.nivel (
    id                          SERIAL PRIMARY KEY,
    nombre                      TEXT NOT NULL UNIQUE,          -- p.ej. 'basico', 'avanzado'
    descripcion                 TEXT
);

INSERT INTO auth.nivel (nombre, descripcion) VALUES
    ('basico', 'Nivel de servicio básico'),
    ('avanzado', 'Nivel de servicio avanzado');

CREATE TABLE auth.usuario (
    id                  SERIAL PRIMARY KEY,
    codigo              TEXT NOT NULL UNIQUE,
    hash_password       TEXT NOT NULL,
    rol_id              INTEGER REFERENCES auth.rol(id),
    nivel_id            INTEGER REFERENCES auth.nivel(id),  -- NULL para operador/admin
    estado              TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (estado IN ('ACTIVE', 'INACTIVE', 'BLOCKED')),
    creado_por          INTEGER REFERENCES auth.usuario(id),          -- NULL solo para la primera cuenta admin
    fecha_creacion      TIMESTAMP NOT NULL DEFAULT now(),

    -- un consumidor debe tener nivel de servicio; operador/admin no
    CONSTRAINT chk_nivel_segun_rol CHECK (
        (rol_id = 1 AND nivel_id IS NOT NULL)
        OR (rol_id != 1 AND nivel_id IS NULL)
    )
);

INSERT INTO auth.usuario (codigo, hash_password, rol_id, nivel_id, creado_por) VALUES
    ('20260001', '$argon2id$v=19$m=16,t=2,p=1$R3pXUEhxWGR1WnhNQkUzTw$iwIAr8qyKxalgV/SWVkYug', 1, 1, NULL),  -- usuario consumidor basico 20260001-consumidor
    ('20260002', '$argon2id$v=19$m=16,t=2,p=1$MDZ2aHZsM0JHb3ZsaG5KRg$4jxDWd4T0xs1kTZxt3ttWg', 1, 2, NULL),  -- usuario consumidor avanzado 20260002-consumidor
    ('operador', '$argon2id$v=19$m=16,t=2,p=1$OThZM2RRaU00NEZxbFM4bw$zg1BBvSyLTDCxVxnpAI1Yg', 2, NULL, NULL),  -- usuario operador-operador
    ('admin', '$argon2id$v=19$m=16,t=2,p=1$OThZM2RRaU00NEZxbFM4bw$JROgUqUKhYFy7sPqed/VWg', 3, NULL, NULL);     -- usuario admin-admin

CREATE TABLE auth.refresh_token (
    id              UUID PRIMARY KEY,
    usuario_id      INTEGER NOT NULL REFERENCES auth.usuario(id) ON DELETE CASCADE,
    familia_id      UUID NOT NULL,                 -- cadena de rotación
    token_hash      TEXT NOT NULL UNIQUE,          -- sha256 del token; nunca el token
    creado_en       TIMESTAMP NOT NULL DEFAULT now(),
    expira_en       TIMESTAMP NOT NULL,
    revocado_en     TIMESTAMP,
    reemplazado_por UUID REFERENCES auth.refresh_token(id)
);
CREATE INDEX idx_refresh_usuario ON auth.refresh_token(usuario_id);

CREATE TABLE auth.cuota (
    id              SERIAL PRIMARY KEY,
    nivel_id        INTEGER NOT NULL REFERENCES auth.nivel(id) ON DELETE CASCADE,
    recurso         TEXT NOT NULL,          -- 'vcpu', 'ram_mb', 'disk_mb', etc.
    prometido       NUMERIC NOT NULL,
    UNIQUE (nivel_id, recurso)
);

INSERT INTO auth.cuota (nivel_id, recurso, prometido) VALUES
    (1, 'vcpu', 8),
    (1, 'ram_mb', 4096),
    (1, 'disk_mb', 14000),
    (2, 'vcpu', 16),
    (2, 'ram_mb', 8192),
    (2, 'disk_mb', 28000);

CREATE TABLE auth.cuota_override (
    id              SERIAL PRIMARY KEY,
    usuario_id      INTEGER NOT NULL REFERENCES auth.usuario(id) ON DELETE CASCADE,
    recurso         TEXT NOT NULL,          -- 'vcpu', 'ram_mb', 'disk_mb', etc.
    prometido       NUMERIC NOT NULL,
    creado_por      INTEGER NOT NULL REFERENCES auth.usuario(id),
    fecha_creacion  TIMESTAMP NOT NULL DEFAULT now(),
    UNIQUE (usuario_id, recurso)
);

CREATE INDEX idx_usuario_nivel ON auth.usuario(nivel_id);
CREATE INDEX idx_cuota_override_nivel ON auth.cuota_override(usuario_id);

-- Slices — infraestructura

CREATE TABLE slices.cluster (
    id                          SERIAL PRIMARY KEY,
    nombre                      TEXT NOT NULL UNIQUE
);

INSERT INTO slices.cluster (nombre) VALUES
    ('linux'),
    ('openstack');

CREATE TABLE slices.zona_disponibilidad (
    id                              SERIAL PRIMARY KEY,
    nombre                          TEXT NOT NULL UNIQUE,
    cluster_id                      INTEGER REFERENCES slices.cluster(id),
    estado                          TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (estado IN ('ACTIVE', 'MAINTENANCE', 'DOWN')),
    -- Allocattion ratio config. Quizas en otra tabla? aunque no es cambiante.
    cpu_allocation_ratio_default    NUMERIC(4,1) NOT NULL DEFAULT 1.0,
    cpu_allocation_ratio_limit      NUMERIC(4,1) NOT NULL DEFAULT 1.5,
    ram_allocation_ratio_default    NUMERIC(4,1) NOT NULL DEFAULT 1.0,
    ram_allocation_ratio_limit      NUMERIC(4,1) NOT NULL DEFAULT 1.5,
    disk_allocation_ratio_default   NUMERIC(4,1) NOT NULL DEFAULT 1.0,
    disk_allocation_ratio_limit     NUMERIC(4,1) NOT NULL DEFAULT 1.5,

    CONSTRAINT chk_ratio_cpu_valido  CHECK (cpu_allocation_ratio_default  <= cpu_allocation_ratio_limit),
    CONSTRAINT chk_ratio_ram_valido  CHECK (ram_allocation_ratio_default  <= ram_allocation_ratio_limit),
    CONSTRAINT chk_ratio_disk_valido CHECK (disk_allocation_ratio_default <= disk_allocation_ratio_limit)
);

INSERT INTO slices.zona_disponibilidad (nombre, cluster_id, cpu_allocation_ratio_default, cpu_allocation_ratio_limit, ram_allocation_ratio_default, ram_allocation_ratio_limit, disk_allocation_ratio_default, disk_allocation_ratio_limit) VALUES
    ('linx-1', 1, 4.0, 4.5, 1.0, 1.5, 1.0, 1.5),     -- Linux: nivel basico y avanzado, densidad alta 
    ('linx-2', 1, 3.0, 3.5, 1.0, 1.5, 1.0, 1.5),     -- Linux: nivel avanzado, densidad baja
    ('openst-1', 2, 3.0, 3.5, 1.0, 1.5, 1.0, 1.5);     -- OpenStack: nivel avanzado, densidad media

CREATE TABLE auth.nivel_accede_zona (
    nivel_id INTEGER NOT NULL,
    zona_id INTEGER NOT NULL,
    PRIMARY KEY (nivel_id, zona_id),
    
    FOREIGN KEY (nivel_id) REFERENCES auth.nivel(id) ON DELETE CASCADE,
    FOREIGN KEY (zona_id) REFERENCES slices.zona_disponibilidad(id) ON DELETE CASCADE
);

INSERT INTO auth.nivel_accede_zona (nivel_id, zona_id) VALUES
    (1, 1),  -- nivel basico accede a linx-1
    (2, 1),  -- nivel avanzado accede a linx-1
    (2, 2),  -- nivel avanzado accede a linx-2
    (2, 3);  -- nivel avanzado accede a openst-1

CREATE TABLE slices.servidor (
    id                  SERIAL PRIMARY KEY,
    ip_serv             INET NOT NULL UNIQUE,
    mac_serv            MACADDR NOT NULL UNIQUE,
    ssh_port            INTEGER NOT NULL UNIQUE CHECK (ssh_port BETWEEN 1024 AND 65535),
    total_cpu_cores     INTEGER NOT NULL,
    total_ram_mb        INTEGER NOT NULL,
    total_disk_mb       INTEGER NOT NULL,
    vcpu_reserved      INTEGER NOT NULL DEFAULT 0 CHECK (vcpu_reserved >= 0),
    vram_mb_reserved   INTEGER NOT NULL DEFAULT 0 CHECK (vram_mb_reserved >= 0),
    vdisk_mb_reserved  INTEGER NOT NULL DEFAULT 0 CHECK (vdisk_mb_reserved >= 0),
    zona_id             INTEGER REFERENCES slices.zona_disponibilidad(id),
    -- Una fila nueva por descubrir (recursos en 0) debe insertarse como 'DOWN'; el descubrimiento (exitoso) la activa
    estado              TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (estado IN ('ACTIVE', 'MAINTENANCE', 'DOWN'))
);

INSERT INTO slices.servidor (ip_serv, mac_serv, ssh_port, total_cpu_cores, total_ram_mb, total_disk_mb, zona_id) VALUES
    ('192.168.201.1', 'fa:16:3e:6d:2a:ec', 5811, 4, 3490, 7000, 1),       -- server 1
    ('192.168.201.2', 'fa:16:3e:0c:21:0d', 5812, 4, 3490, 7300, 2),       -- server 2
    ('192.168.201.3', 'fa:16:3e:05:b2:5d', 5813, 4, 3490, 7100, 2),       -- server 3
    ('192.168.201.4', 'fa:16:3e:71:e4:8e', 5814, 4, 3490, 7100, 2),       -- server 4
    -- Workers OpenStack (ids 5-7 = OS_COMPUTE_HOSTS 5:worker1,6:worker2,7:worker3).
    -- Físico: 4 vCPU, 3935 MB RAM, 9750 MB disco; se deja margen para
    -- nova-compute y el agente OVS de Neutron.
    ('192.168.202.2', 'fa:16:3e:ee:0c:46', 5822, 4, 3100, 6400, 3),       -- worker 1
    ('192.168.202.3', 'fa:16:3e:24:7d:00', 5823, 4, 3100, 6400, 3),       -- worker 2
    ('192.168.202.4', 'fa:16:3e:d3:f3:4d', 5824, 4, 3100, 6400, 3);       -- worker 3

CREATE TABLE slices.image (
    id                      SERIAL PRIMARY KEY,
    nombre                  TEXT NOT NULL UNIQUE,
    cluster_compatible      INTEGER REFERENCES slices.cluster(id),  -- puede ser NULL, cluster donde se puede desplegar la imagen
    ruta_referencia         TEXT NOT NULL,   -- ubicación/id real de la imagen
    diskmb_size             INTEGER NOT NULL,  -- verificar con flavor
    cloud_init              BOOLEAN NOT NULL DEFAULT TRUE,
    contador_refs           INTEGER NOT NULL DEFAULT 0,
    estado                  TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (estado IN ('ACTIVE', 'DEPRECATED', 'DELETED'))
);

INSERT INTO slices.image (nombre, cluster_compatible, ruta_referencia, diskmb_size, cloud_init) VALUES
    ('Cirros', 1, 'cirros-0.6.2-x86_64-disk.img', 150, FALSE),
    ('Ubuntu', 1, 'focal-server-cloudimg-amd64.img', 2350, TRUE),
    ('Ubuntu 24.04', 1, 'ubuntu-24.04-minimal-cloudimg-amd64.img', 3600, TRUE),
    ('Ubuntu 20.04', 1, 'focal-server-cloudimg-amd64.img', 2450, TRUE),
    -- OpenStack: ruta_referencia = nombre exacto de la imagen en Glance
    ('Cirros OpenStack', 2, 'cirros', 150, FALSE),
    ('Ubuntu 20.04 OpenStack', 2, 'ubuntu-20.04', 2450, TRUE);

CREATE TABLE slices.flavor (
    id                  SERIAL PRIMARY KEY,
    "name"              TEXT NOT NULL UNIQUE,
    descripcion         TEXT NOT NULL,
    vcpu                INTEGER NOT NULL,
    vram_mb             INTEGER NOT NULL,
    vdisk_mb            INTEGER NOT NULL,
    activo              BOOLEAN NOT NULL DEFAULT TRUE
);

INSERT INTO slices.flavor (name, descripcion, vcpu, vram_mb, vdisk_mb) VALUES
    ('verde-ex2', 'Verde: ex1', 1, 500, 2800),
    ('rojo-ex2', 'Rojo: ex1', 1, 500, 2800),
    ('micro-v1', 'Micro: 1 vCPU, 256 MB RAM, 1 GB disco', 1, 256, 1000),
    ('small-v1', 'Pequeño: 1 vCPU, 512 MB RAM, 1 GB disco', 1, 512, 1000),
    ('medium-v1', 'Mediano: 2 vCPU, 512 MB RAM, 600 MB disco', 1, 512, 2500),
    ('large-v1', 'Grande: 4 vCPU, 1 GB RAM, 1 GB disco', 2, 1024, 4000);


-- slices — plantillas y slices

CREATE TABLE slices.plantilla (
    id              SERIAL PRIMARY KEY,
    dueño_id        INTEGER REFERENCES auth.usuario(id),   -- NULL si es plantilla oficial
    nombre          TEXT NOT NULL,
    spec            JSONB NOT NULL -- ,
    -- visibilidad     TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibilidad IN ('PRIVATE', 'SHARED', 'OFFICIAL'))
);

-- slices y slice_versiones se referencian mutuamente: FK circular, y se agrega después.
CREATE TABLE slices.slice (
    id                  SERIAL PRIMARY KEY,
    usuario_id          INTEGER NOT NULL REFERENCES auth.usuario(id),
    nombre              TEXT NOT NULL,
    estado              TEXT NOT NULL DEFAULT 'DRAFT' CHECK (
                            estado IN ('DRAFT', 'UPDATING', 'RUNNING', 'STOPPED', 'FAILED', 'ELIMINATED')
                        ),
    zona_id             INTEGER NOT NULL REFERENCES slices.zona_disponibilidad(id),
    cluster_id          INTEGER NOT NULL REFERENCES slices.cluster(id),
    version_activa_id   INTEGER DEFAULT NULL,   -- FK tras crear slice_version, una por slice
    vlan_stag           INTEGER CHECK (vlan_stag IS NULL OR vlan_stag BETWEEN 100 AND 999),
    red_deployment_id   INTEGER,
    fecha_creacion      TIMESTAMP NOT NULL DEFAULT now(),
    fecha_modificacion  TIMESTAMP NOT NULL DEFAULT now()
);

INSERT INTO slices.slice
    (usuario_id, nombre, estado, zona_id, cluster_id, version_activa_id)
VALUES
    (1, 'Slice de prueba 1', 'DRAFT', 1, 1, NULL);

CREATE TABLE slices.slice_version (
    id                  SERIAL PRIMARY KEY,
    slice_id            INTEGER NOT NULL REFERENCES slices.slice(id) ON DELETE CASCADE,
    numero_version      INTEGER NOT NULL,
    spec                JSONB NOT NULL,
    custom              BOOLEAN NOT NULL DEFAULT FALSE,
    plantilla_origen_id INTEGER REFERENCES slices.plantilla(id),
    estado_version      TEXT NOT NULL DEFAULT 'DRAFT' CHECK (
                            estado_version IN ('DRAFT', 'APPROVAL_PENDING', 'DEPLOYING', 'ACTIVE', 'INCONSISTENT', 'ARCHIVED')
                        ),
    UNIQUE (slice_id, numero_version)
);

INSERT INTO slices.slice_version (slice_id, numero_version, spec, custom, plantilla_origen_id, estado_version) VALUES
    (1, 1, '{"nodos": [], "enlaces": []}', FALSE, NULL, 'DRAFT');

ALTER TABLE slices.slice
    ADD CONSTRAINT fk_slices_version_activa
    FOREIGN KEY (version_activa_id) REFERENCES slices.slice_version(id);


-- slices — topología (grafo de nodos y enlaces)

CREATE TABLE slices.slice_nodo (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slice_id            INTEGER NOT NULL REFERENCES slices.slice(id) ON DELETE CASCADE,
    "name"              TEXT NOT NULL,
    -- especificacion      JSONB NOT NULL,
    defin_version_id    INTEGER NOT NULL REFERENCES slices.slice_version(id),
    flavor_id           INTEGER NOT NULL REFERENCES slices.flavor(id),
    imagen_id           INTEGER NOT NULL REFERENCES slices.image(id),
    estado_nodo         TEXT NOT NULL DEFAULT 'PENDING' CHECK (
                            estado_nodo IN ('PENDING', 'RUNNING', 'STOPPED', 'FAILED', 'DELETED')
                        ),
    public_access       BOOLEAN NOT NULL DEFAULT FALSE,
    server_id           INTEGER DEFAULT NULL,
    vnc_display         INTEGER DEFAULT NULL,
    pid                 INTEGER DEFAULT NULL,
    deployment_id       INTEGER
);

CREATE UNIQUE INDEX uq_slice_nodo_server_vnc_display
    ON slices.slice_nodo (server_id, vnc_display)
    WHERE estado_nodo <> 'DELETED'
      AND server_id IS NOT NULL
      AND vnc_display IS NOT NULL;

-- INSERT INTO slices.slice_nodo (slice_id, defin_version_id, name, flavor_id, imagen_id, estado_nodo) VALUES
--    (1, 1, 'Nodo 1A', 1, 1, 'PENDING'),
--    (1, 1, 'Nodo 1B', 2, 1, 'PENDING'),
--    (1, 1, 'Nodo 1C', 3, 1, 'PENDING');


CREATE TABLE slices.slice_enlace (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slice_id            INTEGER NOT NULL REFERENCES slices.slice(id) ON DELETE CASCADE,
    name                TEXT NOT NULL,
    public              BOOLEAN NOT NULL DEFAULT FALSE,
    defin_version_id    INTEGER NOT NULL REFERENCES slices.slice_version(id),
    cidr                CIDR,
    vlan_ctag           INTEGER,
    estado              TEXT NOT NULL DEFAULT 'PENDING' CHECK (
                            estado IN ('PENDING', 'CREATED', 'DELETED', 'FAILED')
                        ),
    deployment_id       INTEGER,
    CONSTRAINT chk_private_link_network CHECK (
        public
        OR (cidr IS NULL AND vlan_ctag IS NULL)
        OR (
            cidr IS NOT NULL
            AND masklen(cidr) BETWEEN 24 AND 30
            AND vlan_ctag BETWEEN 2 AND 1999
        )
    ),
    CONSTRAINT chk_public_link_network CHECK (
        NOT public OR (cidr IS NULL AND vlan_ctag IS NULL)
    )
);

CREATE UNIQUE INDEX uq_enlace_publico_slice
    ON slices.slice_enlace (slice_id)
    WHERE public AND estado <> 'DELETED';
CREATE UNIQUE INDEX uq_enlace_vlan_ctag
    ON slices.slice_enlace (slice_id, vlan_ctag)
    WHERE vlan_ctag IS NOT NULL AND estado <> 'DELETED';
CREATE UNIQUE INDEX uq_enlace_cidr_slice
    ON slices.slice_enlace (slice_id, cidr)
    WHERE cidr IS NOT NULL AND estado <> 'DELETED';

CREATE TABLE slices.slice_enlace_puerto (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    enlace_id           UUID NOT NULL REFERENCES slices.slice_enlace(id) ON DELETE CASCADE,
    nodo_id             UUID NOT NULL REFERENCES slices.slice_nodo(id),
    public              BOOLEAN NOT NULL DEFAULT FALSE,
    defin_version_id    INTEGER NOT NULL REFERENCES slices.slice_version(id),
    nic_index           SMALLINT CHECK (nic_index >= 0),
    mac                 MACADDR,
    ip                  INET,
    estado              TEXT NOT NULL DEFAULT 'PENDING' CHECK (
                            estado IN ('PENDING', 'ATTACHED', 'FAILED', 'DELETED')
                        ),
    deployment_id       INTEGER
);

CREATE UNIQUE INDEX uq_puerto_enlace_nodo
    ON slices.slice_enlace_puerto (enlace_id, nodo_id)
    WHERE estado <> 'DELETED';
CREATE UNIQUE INDEX uq_puerto_publico_nodo
    ON slices.slice_enlace_puerto (nodo_id)
    WHERE public AND estado <> 'DELETED';
CREATE UNIQUE INDEX uq_puerto_nic_nodo
    ON slices.slice_enlace_puerto (nodo_id, nic_index)
    WHERE nic_index IS NOT NULL AND estado <> 'DELETED';
CREATE UNIQUE INDEX uq_puerto_ip_privada
    ON slices.slice_enlace_puerto (enlace_id, ip)
    WHERE NOT public AND ip IS NOT NULL AND estado <> 'DELETED';
CREATE UNIQUE INDEX uq_puerto_ip_publica
    ON slices.slice_enlace_puerto (ip)
    WHERE public AND ip IS NOT NULL AND estado <> 'DELETED';
CREATE UNIQUE INDEX uq_puerto_mac
    ON slices.slice_enlace_puerto (mac)
    WHERE mac IS NOT NULL AND estado <> 'DELETED';

CREATE INDEX idx_slice_nodos_version ON slices.slice_nodo(defin_version_id);
CREATE INDEX idx_slice_enlaces_version ON slices.slice_enlace(defin_version_id);
CREATE INDEX idx_enlace_puertos_version ON slices.slice_enlace_puerto(defin_version_id);
CREATE UNIQUE INDEX uq_slice_vlan_stag
    ON slices.slice (cluster_id, vlan_stag)
    WHERE vlan_stag IS NOT NULL AND estado <> 'ELIMINATED';


-- slices — despliegue (workflows de cambios de slice)
CREATE TABLE slices.deployment (             -- una fila por intento. ejem. actualizar versión A a la B
    id                  SERIAL PRIMARY KEY,
    slice_id            INTEGER NOT NULL REFERENCES slices.slice(id),
    origin_version_id   INTEGER REFERENCES slices.slice_version(id),
    target_version_id   INTEGER REFERENCES slices.slice_version(id),
    tipo                TEXT NOT NULL CHECK (tipo IN ('DEPLOY', 'UPDATE', 'START', 'STOP', 'DESTROY')),
    estado              TEXT NOT NULL DEFAULT 'PENDING' CHECK (estado IN ('PENDING', 'IN_PROGRESS', 'REJECTED', 'COMPENSATED', 'COMPLETED', 'FAILED')),
    workflow_id         TEXT UNIQUE,                     -- id del workflow temporal
    plan                JSONB,                                 -- changeset congelado
    error               JSONB,                                 -- errores del despliegue
    reserved_at         TIMESTAMP DEFAULT NULL,
    solicitado_por      INTEGER NOT NULL REFERENCES auth.usuario(id),
    created_at          TIMESTAMP NOT NULL DEFAULT now(),
    finished_at         TIMESTAMP
);

CREATE UNIQUE INDEX uq_deployment_slice_activo ON slices.deployment (slice_id, workflow_id);
CREATE UNIQUE INDEX uq_deployment_slice_version ON slices.deployment (slice_id) WHERE estado IN ('PENDING', 'IN_PROGRESS');

ALTER TABLE slices.slice
    ADD CONSTRAINT fk_slice_red_deployment
    FOREIGN KEY (red_deployment_id) REFERENCES slices.deployment(id);

ALTER TABLE slices.slice_nodo
    ADD CONSTRAINT fk_slice_nodo_deployment
    FOREIGN KEY (deployment_id) REFERENCES slices.deployment(id);

ALTER TABLE slices.slice_enlace
    ADD CONSTRAINT fk_slice_enlace_deployment
    FOREIGN KEY (deployment_id) REFERENCES slices.deployment(id);

ALTER TABLE slices.slice_enlace_puerto
    ADD CONSTRAINT fk_slice_enlace_puerto_deployment
    FOREIGN KEY (deployment_id) REFERENCES slices.deployment(id);


-- slices — reservas (libro de VM Placement)
CREATE TABLE slices.reserva_nodo (
    id                  SERIAL PRIMARY KEY,
    servidor_id         INTEGER NOT NULL REFERENCES slices.servidor(id),
    nodo_id             UUID NOT NULL REFERENCES slices.slice_nodo(id),
    createdby_deployment_id    INTEGER NOT NULL REFERENCES slices.deployment(id),
    recurso             TEXT NOT NULL,      -- 'vcpu', 'vram_mb', 'vdisk_mb'.
    cantidad_reservada  INTEGER NOT NULL CHECK (cantidad_reservada > 0),
    estado              TEXT NOT NULL DEFAULT 'RESERVED' CHECK (estado IN ('RESERVED', 'RELEASED')),
    fecha_reserva       TIMESTAMP NOT NULL DEFAULT now(),
    fecha_liberacion    TIMESTAMP
);

CREATE INDEX idx_reservas_servidor ON slices.reserva_nodo(servidor_id);
CREATE UNIQUE INDEX uq_reserva_nodo_activa ON slices.reserva_nodo (nodo_id, recurso) WHERE estado = 'RESERVED';
CREATE INDEX idx_reservas_nodo ON slices.reserva_nodo(nodo_id);

-- slices — aprobaciones
CREATE TABLE slices.solicitud_aprobacion (
    id                  SERIAL PRIMARY KEY,
    deployment_id       INTEGER NOT NULL REFERENCES slices.deployment(id) ON DELETE CASCADE,
    usuario_id          INTEGER NOT NULL REFERENCES auth.usuario(id),
    estado              TEXT NOT NULL DEFAULT 'VALIDATING' CHECK (estado IN ('VALIDATING', 'PENDING', 'APPROVED', 'REJECTED_BY_SYSTEM', 'REJECTED_BY_OPERATOR')),
    operador_id         INTEGER REFERENCES auth.usuario(id),
    fecha_sol           TIMESTAMP NOT NULL DEFAULT now(),
    motivo              TEXT
);

-- slices — reglas de seguridad globales (puertos públicos, gestionadas por Admin)
CREATE TABLE slices.security_rule (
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
);

INSERT INTO slices.security_rule (nombre, direction, protocol, port_min, port_max, remote_cidr, enabled) VALUES
    ('SSH acceso remoto', 'ingress', 'tcp', 22, 22, '0.0.0.0/0', TRUE),
    ('ICMP diagnóstico', 'ingress', 'icmp', NULL, NULL, '0.0.0.0/0', TRUE),
    ('HTTP web', 'ingress', 'tcp', 80, 80, '0.0.0.0/0', FALSE);