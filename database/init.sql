-- 1. Usuarios que han iniciado sesión vía IdP (Aprovisionamiento JIT, sin contraseñas)
CREATE TABLE IF NOT EXISTS usuarios_locales (
    id_idp VARCHAR(50) PRIMARY KEY,
    nombre VARCHAR(150) NOT NULL,
    email VARCHAR(150) NOT NULL,
    roles JSONB NOT NULL, -- Ej: ["DOCENTE", "DIRECTOR"]
    facultad_id VARCHAR(20) NOT NULL,
    escuela_id VARCHAR(20),
    departamento_id VARCHAR(20),
    ultimo_acceso TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 2. Catálogo de materias del plan de estudios (1 carrera por escuela)
CREATE TABLE IF NOT EXISTS materias_plan (
    id SERIAL PRIMARY KEY,
    escuela_id VARCHAR(20) NOT NULL,
    codigo VARCHAR(15) NOT NULL UNIQUE,
    nombre VARCHAR(150) NOT NULL,
    uv INT NOT NULL DEFAULT 4,
    ciclo_pensum INT NOT NULL,
    horas_teoricas INT NOT NULL DEFAULT 4,
    horas_practicas INT NOT NULL DEFAULT 2
);

-- 3. Ciclos académicos (Aperturados y cerrados por el Vicedecano de Facultad)
CREATE TABLE IF NOT EXISTS ciclos_academicos (
    id SERIAL PRIMARY KEY,
    facultad_id VARCHAR(20) NOT NULL,
    anio INT NOT NULL,
    numero_ciclo INT NOT NULL CHECK (numero_ciclo IN (1, 2)),
    estado VARCHAR(20) NOT NULL DEFAULT 'ABIERTO' CHECK (estado IN ('ABIERTO', 'CERRADO')),
    fecha_apertura TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    fecha_cierre TIMESTAMP,
    abierto_por VARCHAR(50) NOT NULL,
    cerrado_por VARCHAR(50)
);

-- Garantizar que solo exista un ciclo ABIERTO a la vez por facultad
CREATE UNIQUE INDEX idx_un_ciclo_abierto_por_facultad 
ON ciclos_academicos (facultad_id) 
WHERE estado = 'ABIERTO';

-- 4. Cabecera de Asignación de Carga (Solo 1 por escuela en cada ciclo)
CREATE TABLE IF NOT EXISTS cargas_academicas (
    id SERIAL PRIMARY KEY,
    escuela_id VARCHAR(20) NOT NULL,
    ciclo_id INT NOT NULL REFERENCES ciclos_academicos(id),
    estado VARCHAR(20) NOT NULL DEFAULT 'BORRADOR' CHECK (estado IN ('BORRADOR', 'OFICIALIZADO')),
    creado_por VARCHAR(50) NOT NULL,
    fecha_creacion TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    oficializado_por VARCHAR(50),
    fecha_oficializacion TIMESTAMP,
    UNIQUE (escuela_id, ciclo_id)
);

-- 5. Detalle de asignaciones (Materias, grupos y docentes asignados)
CREATE TABLE IF NOT EXISTS detalle_carga (
    id SERIAL PRIMARY KEY,
    carga_id INT NOT NULL REFERENCES cargas_academicas(id) ON DELETE CASCADE,
    materia_id INT NOT NULL REFERENCES materias_plan(id),
    docente_id VARCHAR(50) NOT NULL,
    docente_nombre VARCHAR(150) NOT NULL,
    departamento_id VARCHAR(20) NOT NULL,
    tipo_grupo VARCHAR(20) NOT NULL CHECK (tipo_grupo IN ('TEORICO', 'LABORATORIO', 'DISCUSION')),
    numero_grupo INT NOT NULL,
    horas_asignadas INT NOT NULL DEFAULT 4,
    UNIQUE (carga_id, materia_id, tipo_grupo, numero_grupo)
);

-- 6. Bitácora de auditoría (Para rastrear cambios post-oficialización y cierres)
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
-- DATOS SEMILLA: Catálogo de Materias del Plan de Estudios (Carrera: Ing. Sistemas - EISI)
-- =========================================================================
INSERT INTO materias_plan (escuela_id, codigo, nombre, uv, ciclo_pensum, horas_teoricas, horas_practicas) VALUES
('EISI', 'PRN115', 'Programación I', 4, 3, 4, 2),
('EISI', 'PRN215', 'Programación II', 4, 4, 4, 2),
('EISI', 'ESD115', 'Estructuras de Datos', 4, 5, 4, 2),
('EISI', 'HDP115', 'Herramientas de Productividad', 4, 6, 4, 2),
('EISI', 'BAD115', 'Bases de Datos', 4, 6, 4, 2),
('EISI', 'SIO115', 'Sistemas Operativos', 4, 7, 4, 2),
('EISI', 'PPI115', 'Proyecto de Programación en Internet', 4, 8, 4, 2),
('EISI', 'ARC115', 'Arquitectura de Computadoras', 4, 7, 4, 2)
ON CONFLICT (codigo) DO NOTHING;