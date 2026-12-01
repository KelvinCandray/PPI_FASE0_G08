-- 1. Catálogos Institucionales Sincronizados (Soporte Modo Intranet - CU-06)
CREATE TABLE IF NOT EXISTS facultades_locales (
    id VARCHAR(20) PRIMARY KEY,
    nombre VARCHAR(150) NOT NULL
);

CREATE TABLE IF NOT EXISTS escuelas_locales (
    id VARCHAR(20) PRIMARY KEY,
    facultad_id VARCHAR(20) NOT NULL REFERENCES facultades_locales(id),
    nombre VARCHAR(150) NOT NULL,
    carrera VARCHAR(150) NOT NULL
);

CREATE TABLE IF NOT EXISTS docentes_locales (
    id VARCHAR(50) PRIMARY KEY,
    nombre VARCHAR(150) NOT NULL,
    email VARCHAR(150) NOT NULL,
    escuela_id VARCHAR(20) NOT NULL REFERENCES escuelas_locales(id),
    departamento_id VARCHAR(20) NOT NULL,
    activo BOOLEAN NOT NULL DEFAULT TRUE
);

-- 2. Usuarios que han iniciado sesión vía IdP (Aprovisionamiento JIT, sin contraseñas - RN-23)
CREATE TABLE IF NOT EXISTS usuarios_locales (
    id_idp VARCHAR(50) PRIMARY KEY,
    nombre VARCHAR(150) NOT NULL,
    email VARCHAR(150) NOT NULL,
    roles JSONB NOT NULL,
    facultad_id VARCHAR(20),
    escuela_id VARCHAR(20),
    departamento_id VARCHAR(20),
    ultimo_acceso TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 3. Catálogo de materias del plan de estudios (1 carrera por escuela - RN-06, CU-11)
CREATE TABLE IF NOT EXISTS materias_plan (
    id SERIAL PRIMARY KEY,
    escuela_id VARCHAR(20) NOT NULL,
    codigo VARCHAR(15) NOT NULL UNIQUE,
    nombre VARCHAR(150) NOT NULL,
    uv INT NOT NULL DEFAULT 4,
    ciclo_pensum INT NOT NULL,
    activa BOOLEAN NOT NULL DEFAULT TRUE
);

-- 4. Ciclos académicos (Aperturados y cerrados por el Vicedecano - CU-01)
CREATE TABLE IF NOT EXISTS ciclos_academicos (
    id SERIAL PRIMARY KEY,
    facultad_id VARCHAR(20) NOT NULL,
    nombre VARCHAR(100) NOT NULL,
    anio INT NOT NULL,
    numero_ciclo INT NOT NULL CHECK (numero_ciclo IN (1, 2)),
    fecha_inicio DATE NOT NULL,
    fecha_fin DATE NOT NULL,
    estado VARCHAR(20) NOT NULL DEFAULT 'ABIERTO' CHECK (estado IN ('ABIERTO', 'CERRADO')),
    fecha_apertura TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    fecha_cierre TIMESTAMP,
    abierto_por VARCHAR(50) NOT NULL,
    cerrado_por VARCHAR(50)
);

-- Solo 1 ciclo ABIERTO a la vez por facultad (RN-13)
CREATE UNIQUE INDEX idx_un_ciclo_abierto_por_facultad 
ON ciclos_academicos (facultad_id) 
WHERE estado = 'ABIERTO';

-- 5. Cabecera de Asignación de Carga (1 por escuela/ciclo - RN-02, Control concurrencia - RN-17)
CREATE TABLE IF NOT EXISTS cargas_academicas (
    id SERIAL PRIMARY KEY,
    escuela_id VARCHAR(20) NOT NULL,
    ciclo_id INT NOT NULL REFERENCES ciclos_academicos(id),
    estado VARCHAR(20) NOT NULL DEFAULT 'BORRADOR' CHECK (estado IN ('BORRADOR', 'OFICIALIZADO', 'CERRADA')),
    version INT NOT NULL DEFAULT 1,
    creado_por VARCHAR(50) NOT NULL,
    fecha_creacion TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    oficializado_por VARCHAR(50),
    fecha_oficializacion TIMESTAMP,
    UNIQUE (escuela_id, ciclo_id)
);

-- 6. Detalle de asignaciones (Teórico = 4h, Laboratorio = 2h - RN-09, RN-15)
CREATE TABLE IF NOT EXISTS detalle_carga (
    id SERIAL PRIMARY KEY,
    carga_id INT NOT NULL REFERENCES cargas_academicas(id) ON DELETE CASCADE,
    materia_id INT NOT NULL REFERENCES materias_plan(id),
    docente_id VARCHAR(50) NOT NULL,
    docente_nombre VARCHAR(150) NOT NULL,
    departamento_id VARCHAR(20) NOT NULL,
    tipo_grupo VARCHAR(20) NOT NULL CHECK (tipo_grupo IN ('TEORICO', 'LABORATORIO')),
    numero_grupo INT NOT NULL,
    horas_asignadas INT NOT NULL CHECK (horas_asignadas IN (2, 4)),
    UNIQUE (carga_id, materia_id, tipo_grupo, numero_grupo)
);

-- 7. Bitácora de auditoría
CREATE TABLE IF NOT EXISTS bitacora_auditoria (
    id SERIAL PRIMARY KEY,
    usuario_id VARCHAR(50) NOT NULL,
    accion VARCHAR(100) NOT NULL,
    entidad VARCHAR(50) NOT NULL,
    entidad_id INT NOT NULL,
    detalle TEXT,
    ip_origen VARCHAR(45),
    fecha TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- =========================================================================
-- DATOS SEMILLA INICIALES
-- =========================================================================
INSERT INTO facultades_locales (id, nombre) VALUES
('FIA', 'Facultad de Ingeniería y Arquitectura')
ON CONFLICT (id) DO NOTHING;

INSERT INTO escuelas_locales (id, facultad_id, nombre, carrera) VALUES
('EISI', 'FIA', 'Escuela de Ingeniería de Sistemas Informáticos', 'Ingeniería de Sistemas Informáticos')
ON CONFLICT (id) DO NOTHING;

INSERT INTO docentes_locales (id, nombre, email, escuela_id, departamento_id) VALUES
('USR-002', 'Ing. Carlos Balmore (Director EISI)', 'director.eisi@ues.edu.sv', 'EISI', 'DEP-SW'),
('USR-003', 'Inga. María López (Jefa Depto. Desarrollo SW)', 'maria.lopez@ues.edu.sv', 'EISI', 'DEP-SW'),
('USR-004', 'Ing. Juan Pérez (Jefe Depto. Infraestructura)', 'juan.perez@ues.edu.sv', 'EISI', 'DEP-INF'),
('USR-005', 'Inga. Ana Gómez (Docente Tiempo Completo)', 'ana.gomez@ues.edu.sv', 'EISI', 'DEP-SW')
ON CONFLICT (id) DO NOTHING;

INSERT INTO materias_plan (escuela_id, codigo, nombre, uv, ciclo_pensum) VALUES
('EISI', 'PRN115', 'Programación I', 4, 3),
('EISI', 'PRN215', 'Programación II', 4, 4),
('EISI', 'ESD115', 'Estructuras de Datos', 4, 5),
('EISI', 'HDP115', 'Herramientas de Productividad', 4, 6),
('EISI', 'BAD115', 'Bases de Datos', 4, 6),
('EISI', 'SIO115', 'Sistemas Operativos', 4, 7),
('EISI', 'PPI115', 'Proyecto de Programación en Internet', 4, 8),
('EISI', 'ARC115', 'Arquitectura de Computadoras', 4, 7)
ON CONFLICT (codigo) DO NOTHING;