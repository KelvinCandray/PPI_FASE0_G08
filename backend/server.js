const express = require('express');
const session = require('express-session');
const { createClient } = require('redis');
const RedisStore = require('connect-redis').default;
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const app = express();
app.use(express.json());

// Validación de parámetros críticos al arranque (EF-08 / RNF-08)
const requiredEnv = ['DB_URL', 'JWT_SECRET'];
for (const key of requiredEnv) {
  if (!process.env[key]) {
    console.error(`[ERROR CRÍTICO EF-08] Falta variable de entorno obligatoria: ${key}`);
    process.exit(1);
  }
}

// Estado dinámico de configuración de entorno en memoria/Redis (CU-10)
let envConfig = {
  modo: process.env.MODO_OPERACION || 'INTERNET',
  cdn_url: process.env.CDN_URL || 'https://cdn.tailwindcss.com',
  idp_url: process.env.MOCK_ECOSISTEMA_URL || 'http://mock-ecosistema:4000',
  db_host: 'postgres:5432',
  redis_host: 'redis:6379'
};

// 1. Conexión a PostgreSQL
const pool = new Pool({
  connectionString: process.env.DB_URL
});

// 2. Conexión a Redis (Sesiones compartidas con expiración de 30 min - RNF-10)
const redisClient = createClient({ url: process.env.REDIS_URL || 'redis://redis:6379' });
redisClient.on('error', (err) => console.error('Error en Redis:', err));

(async () => {
  await redisClient.connect();
  const savedConfig = await redisClient.get('sistema_env_config');
  if (savedConfig) envConfig = JSON.parse(savedConfig);
  console.log(`[${process.env.NODE_NAME}] Conectado a Redis (Modo: ${envConfig.modo})`);
})();

app.use(session({
  store: new RedisStore({ client: redisClient }),
  secret: process.env.JWT_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: { maxAge: 30 * 60 * 1000 } // 30 minutos de inactividad (RNF-10)
}));

const JWT_SECRET = process.env.JWT_SECRET;
const ROLES_VALIDOS = ['VICEDECANO', 'DIRECTOR', 'JEFE_DEPARTAMENTO', 'DOCENTE', 'ADMINISTRADOR'];

// =========================================================================
// HELPERS DE AUDITORÍA, FETCH CON TIMEOUT (RNF-09) Y TOKEN M2M
// =========================================================================

async function registrarAuditoria(usuarioId, accion, entidad, entidadId, detalle, ip) {
  try {
    await pool.query(
      `INSERT INTO bitacora_auditoria (usuario_id, accion, entidad, entidad_id, detalle, ip_origen)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [usuarioId, accion, entidad, entidadId || 0, detalle, ip]
    );
  } catch (e) {
    console.error('Error registrando auditoría:', e.message);
  }
}

// Fetch con timeout de 5 segundos y hasta 2 reintentos (RNF-09 / EF-04)
async function fetchConTimeout(url, options = {}, timeoutMs = 5000, reintentos = 2) {
  for (let intento = 0; intento <= reintentos; intento++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);
      return resp;
    } catch (err) {
      clearTimeout(timer);
      if (intento === reintentos) throw err;
    }
  }
}

async function obtenerTokenM2M() {
  let token = await redisClient.get('m2m_token_ecosistema');
  if (token) return token;

  const resp = await fetchConTimeout(`${envConfig.idp_url}/idp/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: process.env.M2M_CLIENT_ID || 'carga-academica-client',
      client_secret: process.env.M2M_CLIENT_SECRET || 'secret-carga-123'
    })
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error('Error obteniendo token M2M del IdP');

  await redisClient.set('m2m_token_ecosistema', data.access_token, { EX: 3000 });
  return data.access_token;
}

// Consultar Procesos de Grado de un docente (INT-03 / RN-10 / RN-18)
async function consultarProcesosGrado(docenteId) {
  const m2mToken = await obtenerTokenM2M();
  const resp = await fetchConTimeout(
    `${envConfig.idp_url}/grado/procesos-activos?docente_id=${encodeURIComponent(docenteId)}`,
    { headers: { Authorization: `Bearer ${m2mToken}` } },
    5000,
    1
  );
  if (!resp.ok) throw new Error('Respuesta inválida de Procesos de Grado');
  const data = await resp.json();
  if (typeof data.procesos_activos !== 'number') {
    throw new Error('Formato inválido desde Procesos de Grado');
  }
  return data.procesos_activos;
}

// =========================================================================
// MIDDLEWARES DE SEGURIDAD Y CONTROL DE ACCESO (RNF-04 / EF-06)
// =========================================================================

function requireAuth(req, res, next) {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: 'Sesión expirada o no autenticado (HTTP 401).' });
  }
  next();
}

function requireRole(rolesPermitidos) {
  return (req, res, next) => {
    const userRoles = req.session.user?.roles || [];
    if (!rolesPermitidos.some(r => userRoles.includes(r))) {
      return res.status(403).json({ error: `Acceso denegado (HTTP 403). Rol requerido: ${rolesPermitidos.join(' o ')}` });
    }
    next();
  };
}

// Middleware para APIs Ofrecidas M2M (CU-04 / INT-04, INT-05, INT-06)
function requireM2M(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Credencial M2M ausente (HTTP 401).' });
  }
  try {
    const decoded = jwt.verify(auth.split(' ')[1], JWT_SECRET);
    if (decoded.type !== 'M2M') {
      return res.status(403).json({ error: 'Token sin permisos de integración entre sistemas (HTTP 403).' });
    }
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Token M2M inválido o expirado (HTTP 401).' });
  }
}

// =========================================================================
// CU-09: INICIAR SESIÓN Y SINCRONIZAR PERFIL FEDERADO (INT-01)
// =========================================================================

app.post('/api/v1/auth/callback', async (req, res) => {
  try {
    const { token } = req.body;
    const payload = jwt.verify(token, JWT_SECRET);

    // CA-12.2: Validar que contenga al menos un rol autorizado
    const rolesUsuario = Array.isArray(payload.roles) ? payload.roles : [];
    const tieneRolValido = rolesUsuario.some(r => ROLES_VALIDOS.includes(r));
    if (!tieneRolValido) {
      return res.status(403).json({ error: 'Su perfil institucional no tiene roles autorizados en este sistema.' });
    }

    // RN-07 & RN-23: Crear o actualizar perfil local sin contraseñas
    await pool.query(
      `INSERT INTO usuarios_locales (id_idp, nombre, email, roles, facultad_id, escuela_id, departamento_id, ultimo_acceso)
       VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
       ON CONFLICT (id_idp) DO UPDATE SET
         nombre = EXCLUDED.nombre,
         email = EXCLUDED.email,
         roles = EXCLUDED.roles,
         facultad_id = EXCLUDED.facultad_id,
         escuela_id = EXCLUDED.escuela_id,
         departamento_id = EXCLUDED.departamento_id,
         ultimo_acceso = CURRENT_TIMESTAMP`,
      [
        payload.id,
        payload.nombre,
        payload.email,
        JSON.stringify(rolesUsuario),
        payload.facultad_id,
        payload.escuela_id,
        payload.departamento_id
      ]
    );

    req.session.user = payload;
    res.json({
      mensaje: 'Sesión federada iniciada',
      user: payload,
      nodo: process.env.NODE_NAME,
      ip: process.env.NODE_IP,
      modo: envConfig.modo
    });
  } catch (err) {
    if (err.code === 'ECONNREFUSED') {
      return res.status(503).json({ error: 'Base de datos no disponible temporalmente (EF-03).' });
    }
    res.status(401).json({ error: 'Token del IdP inválido o expirado.' });
  }
});

app.get('/api/v1/auth/me', (req, res) => {
  res.json({
    authenticated: !!(req.session && req.session.user),
    user: req.session?.user || null,
    nodo: process.env.NODE_NAME || 'Nodo-01',
    ip: process.env.NODE_IP || '127.0.0.1',
    modo: envConfig.modo
  });
});

app.post('/api/v1/auth/logout', (req, res) => {
  req.session.destroy();
  res.json({ mensaje: 'Sesión cerrada' });
});

// =========================================================================
// CU-10: CONFIGURAR PARÁMETROS DEL ENTORNO (Administrador del Sistema)
// =========================================================================

app.get('/api/v1/admin/entorno', requireAuth, requireRole(['ADMINISTRADOR']), (req, res) => {
  res.json(envConfig);
});

app.post('/api/v1/admin/entorno', requireAuth, requireRole(['ADMINISTRADOR']), async (req, res) => {
  const { modo, cdn_url, idp_url, db_host, redis_host } = req.body;

  if (!modo || !['INTERNET', 'INTRANET'].includes(modo) || !idp_url || !db_host || !redis_host) {
    return res.status(400).json({ error: 'Parámetros obligatorios incompletos o modo inválido (EF-08).' });
  }
  if (modo === 'INTERNET' && !cdn_url) {
    return res.status(400).json({ error: 'En modo INTERNET la URL del CDN es obligatoria.' });
  }

  envConfig = {
    modo,
    cdn_url: modo === 'INTRANET' ? 'LOCAL_NGINX' : cdn_url,
    idp_url,
    db_host,
    redis_host
  };

  await redisClient.set('sistema_env_config', JSON.stringify(envConfig));
  await registrarAuditoria(req.session.user.id, 'CONFIGURAR_ENTORNO', 'sistema', 0, `Modo cambiado a ${modo}`, req.ip);

  res.json({ mensaje: `Entorno actualizado a modo ${modo} sin recompilar código.`, config: envConfig });
});

// =========================================================================
// CU-06: SINCRONIZAR CATÁLOGOS INSTITUCIONALES (INT-02)
// =========================================================================

app.post('/api/v1/admin/sincronizar-catalogos', requireAuth, requireRole(['ADMINISTRADOR']), async (req, res) => {
  const client = await pool.connect();
  try {
    const m2mToken = await obtenerTokenM2M();
    const [facResp, escResp, docResp] = await Promise.all([
      fetchConTimeout(`${envConfig.idp_url}/registro/facultades`, { headers: { Authorization: `Bearer ${m2mToken}` } }),
      fetchConTimeout(`${envConfig.idp_url}/registro/escuelas`, { headers: { Authorization: `Bearer ${m2mToken}` } }),
      fetchConTimeout(`${envConfig.idp_url}/registro/docentes`, { headers: { Authorization: `Bearer ${m2mToken}` } })
    ]);

    if (!facResp.ok || !escResp.ok || !docResp.ok) {
      throw new Error('El Servicio de Catálogos Institucionales devolvió un error.');
    }

    const facultades = await facResp.json();
    const escuelas = await escResp.json();
    const docentes = await docResp.json();

    await client.query('BEGIN');
    let creados = 0;
    let actualizados = 0;

    for (const f of facultades) {
      const r = await client.query(
        `INSERT INTO facultades_locales (id, nombre) VALUES ($1, $2)
         ON CONFLICT (id) DO UPDATE SET nombre = EXCLUDED.nombre RETURNING (xmax = 0) AS inserted`,
        [f.id, f.nombre]
      );
      r.rows[0].inserted ? creados++ : actualizados++;
    }

    for (const e of escuelas) {
      const r = await client.query(
        `INSERT INTO escuelas_locales (id, facultad_id, nombre, carrera) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET nombre = EXCLUDED.nombre, carrera = EXCLUDED.carrera RETURNING (xmax = 0) AS inserted`,
        [e.id, e.facultad_id, e.nombre, e.carrera]
      );
      r.rows[0].inserted ? creados++ : actualizados++;
    }

    for (const d of docentes) {
      const r = await client.query(
        `INSERT INTO docentes_locales (id, nombre, email, escuela_id, departamento_id) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET nombre = EXCLUDED.nombre, email = EXCLUDED.email, escuela_id = EXCLUDED.escuela_id, departamento_id = EXCLUDED.departamento_id
         RETURNING (xmax = 0) AS inserted`,
        [d.id, d.nombre, d.email, d.escuela_id, d.departamento_id]
      );
      r.rows[0].inserted ? creados++ : actualizados++;
    }

    await client.query('COMMIT');
    await registrarAuditoria(req.session.user.id, 'SINCRONIZAR_CATALOGOS', 'catalogos', 0, `Creados: ${creados}, Actualizados: ${actualizados}`, req.ip);

    res.json({
      mensaje: creados === 0 && actualizados === 0
        ? 'Los catálogos ya están actualizados.'
        : `Sincronización completada: ${creados} registros nuevos, ${actualizados} actualizados.`,
      creados,
      actualizados
    });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(503).json({ error: `Fallo en sincronización (EF-04/EF-05): ${err.message}. Se conservaron los catálogos previos.` });
  } finally {
    client.release();
  }
});

// =========================================================================
// CU-05 & CU-11: CONSULTAR Y MANTENER CATÁLOGO DE MATERIAS (Director / Jefes)
// =========================================================================

app.get('/api/v1/catalogos', requireAuth, async (req, res) => {
  try {
    const escuelaId = req.session.user.escuela_id || 'EISI';
    const materiasRes = await pool.query(
      'SELECT * FROM materias_plan WHERE escuela_id = $1 AND activa = TRUE ORDER BY ciclo_pensum, codigo',
      [escuelaId]
    );
    // Lee docentes sincronizados localmente (funciona incluso en Intranet aislada - RNF-05)
    const docentesRes = await pool.query(
      'SELECT * FROM docentes_locales WHERE escuela_id = $1 AND activo = TRUE ORDER BY nombre',
      [escuelaId]
    );

    const departamentos = [
      { id: 'DEP-SW', nombre: 'Departamento de Desarrollo de Software' },
      { id: 'DEP-INF', nombre: 'Departamento de Redes e Infraestructura' }
    ];

    res.json({
      materias: materiasRes.rows,
      docentes: docentesRes.rows,
      departamentos
    });
  } catch (err) {
    res.status(503).json({ error: 'Error consultando catálogos locales (EF-03).' });
  }
});

app.post('/api/v1/materias', requireAuth, requireRole(['DIRECTOR']), async (req, res) => {
  const { codigo, nombre, uv, ciclo_pensum } = req.body;
  const user = req.session.user;

  if (!codigo || !nombre || !uv || !ciclo_pensum) {
    return res.status(400).json({ error: 'Todos los campos de la materia son obligatorios.' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO materias_plan (escuela_id, codigo, nombre, uv, ciclo_pensum, activa)
       VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING *`,
      [user.escuela_id, codigo.toUpperCase().trim(), nombre.trim(), uv, ciclo_pensum]
    );
    await registrarAuditoria(user.id, 'CREAR_MATERIA', 'materias_plan', result.rows[0].id, `Materia ${codigo} creada`, req.ip);
    res.json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'El código de materia ya existe en el plan de estudios (RN-22).' });
    }
    res.status(500).json({ error: 'Error al registrar materia.' });
  }
});

app.put('/api/v1/materias/:id', requireAuth, requireRole(['DIRECTOR']), async (req, res) => {
  const { id } = req.params;
  const { nombre, uv, ciclo_pensum } = req.body;
  const user = req.session.user;

  const result = await pool.query(
    `UPDATE materias_plan SET nombre = $1, uv = $2, ciclo_pensum = $3
     WHERE id = $4 AND escuela_id = $5 AND activa = TRUE RETURNING *`,
    [nombre, uv, ciclo_pensum, id, user.escuela_id]
  );
  if (result.rowCount === 0) return res.status(404).json({ error: 'Materia no encontrada.' });

  await registrarAuditoria(user.id, 'EDITAR_MATERIA', 'materias_plan', id, `Materia ID ${id} actualizada`, req.ip);
  res.json(result.rows[0]);
});

app.delete('/api/v1/materias/:id', requireAuth, requireRole(['DIRECTOR']), async (req, res) => {
  const { id } = req.params;
  const user = req.session.user;

  // RN-21: Verificar que no tenga asignaciones en un ciclo abierto
  const enUso = await pool.query(
    `SELECT d.id FROM detalle_carga d
     JOIN cargas_academicas ca ON d.carga_id = ca.id
     JOIN ciclos_academicos c ON ca.ciclo_id = c.id
     WHERE d.materia_id = $1 AND c.estado = 'ABIERTO'`,
    [id]
  );
  if (enUso.rowCount > 0) {
    return res.status(400).json({ error: 'No se puede dar de baja una materia con asignaciones en un ciclo abierto (RN-21).' });
  }

  await pool.query('UPDATE materias_plan SET activa = FALSE WHERE id = $1 AND escuela_id = $2', [id, user.escuela_id]);
  await registrarAuditoria(user.id, 'BAJA_MATERIA', 'materias_plan', id, `Materia ID ${id} dada de baja`, req.ip);
  res.json({ mensaje: 'Materia dada de baja del catálogo.' });
});

// =========================================================================
// CU-01: ADMINISTRAR CICLO ACADÉMICO (Vicedecano de Facultad)
// =========================================================================

app.get('/api/v1/ciclos', requireAuth, async (req, res) => {
  const facultadId = req.session.user.facultad_id || 'FIA';
  const result = await pool.query(
    'SELECT * FROM ciclos_academicos WHERE facultad_id = $1 ORDER BY id DESC',
    [facultadId]
  );
  res.json(result.rows);
});

app.post('/api/v1/ciclos/aperturar', requireAuth, requireRole(['VICEDECANO']), async (req, res) => {
  const { nombre, anio, numero_ciclo, fecha_inicio, fecha_fin } = req.body;
  const user = req.session.user;

  if (!nombre || !anio || !numero_ciclo || !fecha_inicio || !fecha_fin) {
    return res.status(400).json({ error: 'Debe completar nombre, año, ciclo, fecha de inicio y fecha de fin.' });
  }
  if (new Date(fecha_fin) <= new Date(fecha_inicio)) {
    return res.status(400).json({ error: 'La fecha de fin debe ser posterior a la fecha de inicio.' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO ciclos_academicos (facultad_id, nombre, anio, numero_ciclo, fecha_inicio, fecha_fin, estado, abierto_por)
       VALUES ($1, $2, $3, $4, $5, $6, 'ABIERTO', $7) RETURNING *`,
      [user.facultad_id, nombre.trim(), anio, numero_ciclo, fecha_inicio, fecha_fin, user.id]
    );

    await registrarAuditoria(
      user.id, 'APERTURAR_CICLO', 'ciclos_academicos', result.rows[0].id,
      `Ciclo ${nombre} (${numero_ciclo}-${anio}) aperturado`, req.ip
    );
    res.json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Ya existe un ciclo ABIERTO en esta facultad (RN-13). Debe cerrarlo antes de abrir otro.' });
    }
    res.status(500).json({ error: 'Error al aperturar ciclo.' });
  }
});

// Previsualización antes de cerrar ciclo (CU-01/FA-2a: advertir cargas en Borrador)
app.get('/api/v1/ciclos/:id/resumen-cierre', requireAuth, requireRole(['VICEDECANO']), async (req, res) => {
  const { id } = req.params;
  const cargas = await pool.query(
    `SELECT ca.escuela_id, e.nombre AS escuela_nombre, ca.estado
     FROM cargas_academicas ca
     LEFT JOIN escuelas_locales e ON ca.escuela_id = e.id
     WHERE ca.ciclo_id = $1`,
    [id]
  );
  res.json(cargas.rows);
});

app.post('/api/v1/ciclos/:id/cerrar', requireAuth, requireRole(['VICEDECANO']), async (req, res) => {
  const { id } = req.params;
  const user = req.session.user;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE ciclos_academicos
       SET estado = 'CERRADO', fecha_cierre = CURRENT_TIMESTAMP, cerrado_por = $1
       WHERE id = $2 AND facultad_id = $3 AND estado = 'ABIERTO' RETURNING *`,
      [user.id, id, user.facultad_id]
    );

    if (result.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'El ciclo no existe o ya se encuentra cerrado.' });
    }

    // RN-05 & RN-19: Cargas pasan a CERRADA (si estaba en Borrador queda sin oficializar y no se expone)
    await client.query(
      `UPDATE cargas_academicas SET estado = 'CERRADA' WHERE ciclo_id = $1`,
      [id]
    );

    await client.query('COMMIT');
    await registrarAuditoria(user.id, 'CERRAR_CICLO', 'ciclos_academicos', id, `Ciclo ID ${id} cerrado definitivamente`, req.ip);
    res.json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Error al cerrar ciclo.' });
  } finally {
    client.release();
  }
});

// =========================================================================
// CU-02, CU-03, CU-07, CU-12: GESTIÓN Y CONSULTA DE CARGA ACADÉMICA
// =========================================================================

// Consultar disponibilidad real de un docente antes de asignar (CU-02 Paso 4 / INT-03)
app.get('/api/v1/docentes/:docenteId/disponibilidad', requireAuth, async (req, res) => {
  const { docenteId } = req.params;
  const { cargaId } = req.query;

  try {
    const procesosGrado = await consultarProcesosGrado(docenteId);
    const horasGrado = procesosGrado * 2;

    let horasClase = 0;
    if (cargaId) {
      const sumRes = await pool.query(
        'SELECT COALESCE(SUM(horas_asignadas), 0)::int AS total FROM detalle_carga WHERE carga_id = $1 AND docente_id = $2',
        [cargaId, docenteId]
      );
      horasClase = sumRes.rows[0].total;
    }

    const totalUsado = horasClase + horasGrado;
    const disponibles = Math.max(0, 14 - totalUsado);

    res.json({
      docente_id: docenteId,
      horas_clase: horasClase,
      procesos_grado: procesosGrado,
      horas_grado: horasGrado,
      total_usado: totalUsado,
      horas_disponibles: disponibles,
      tope_maximo: 14
    });
  } catch (err) {
    // RN-18 / EF-04: Si Procesos de Grado falla, informar claramente
    res.status(503).json({ error: `No se pudo verificar disponibilidad con el Sistema de Procesos de Grado (EF-04): ${err.message}` });
  }
});

// Vista activa para Director / Jefe / Vicedecano (CU-12)
app.get('/api/v1/carga/activa', requireAuth, async (req, res) => {
  const user = req.session.user;
  const cicloRes = await pool.query(
    `SELECT * FROM ciclos_academicos WHERE facultad_id = $1 ORDER BY id DESC LIMIT 1`,
    [user.facultad_id || 'FIA']
  );

  const ciclo = cicloRes.rows[0] || null;
  if (!ciclo) return res.json({ ciclo: null, carga: null, detalles: [], consolidadoFacultad: [] });

  // Si es Vicedecano, entregar consolidado por escuelas de su facultad (RF-07 / CA-12.3d)
  if (user.roles.includes('VICEDECANO')) {
    const consRes = await pool.query(
      `SELECT e.id AS escuela_id, e.nombre AS escuela_nombre,
              COALESCE(ca.estado, 'SIN_INICIAR') AS estado_carga,
              COUNT(d.id)::int AS total_grupos,
              COALESCE(SUM(d.horas_asignadas), 0)::int AS total_horas
       FROM escuelas_locales e
       LEFT JOIN cargas_academicas ca ON ca.escuela_id = e.id AND ca.ciclo_id = $1
       LEFT JOIN detalle_carga d ON d.carga_id = ca.id
       WHERE e.facultad_id = $2
       GROUP BY e.id, e.nombre, ca.estado
       ORDER BY e.nombre`,
      [ciclo.id, user.facultad_id]
    );
    return res.json({ ciclo, carga: null, detalles: [], consolidadoFacultad: consRes.rows });
  }

  if (!user.escuela_id) return res.json({ ciclo, carga: null, detalles: [] });

  const cargaRes = await pool.query(
    `SELECT * FROM cargas_academicas WHERE escuela_id = $1 AND ciclo_id = $2`,
    [user.escuela_id, ciclo.id]
  );

  const carga = cargaRes.rows[0] || null;
  let detalles = [];
  if (carga) {
    const detRes = await pool.query(
      `SELECT d.*, m.codigo AS materia_codigo, m.nombre AS materia_nombre, m.uv
       FROM detalle_carga d
       JOIN materias_plan m ON d.materia_id = m.id
       WHERE d.carga_id = $1
       ORDER BY m.codigo, d.tipo_grupo, d.numero_grupo`,
      [carga.id]
    );
    detalles = detRes.rows;
  }

  res.json({ ciclo, carga, detalles });
});

// Inicializar propuesta de carga en estado Borrador (CU-02 Paso 1)
app.post('/api/v1/carga/crear', requireAuth, requireRole(['DIRECTOR', 'JEFE_DEPARTAMENTO']), async (req, res) => {
  const user = req.session.user;
  const cicloRes = await pool.query(
    `SELECT * FROM ciclos_academicos WHERE facultad_id = $1 AND estado = 'ABIERTO'`,
    [user.facultad_id]
  );

  if (cicloRes.rowCount === 0) {
    return res.status(400).json({ error: 'No hay ningún ciclo ABIERTO en la facultad (RN-01).' });
  }

  const ciclo = cicloRes.rows[0];
  try {
    const cargaRes = await pool.query(
      `INSERT INTO cargas_academicas (escuela_id, ciclo_id, estado, version, creado_por)
       VALUES ($1, $2, 'BORRADOR', 1, $3) RETURNING *`,
      [user.escuela_id, ciclo.id, user.id]
    );

    await registrarAuditoria(user.id, 'CREAR_CARGA', 'cargas_academicas', cargaRes.rows[0].id, `Carga creada para ${user.escuela_id}`, req.ip);
    res.json(cargaRes.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Ya existe una carga para esta escuela en el ciclo activo (RN-02).' });
    }
    res.status(500).json({ error: 'Error al crear la carga académica.' });
  }
});

// Agregar grupo a la carga (CU-02 con doble validación INT-03, RN-08..RN-18 y concurrencia optimista)
app.post('/api/v1/carga/:cargaId/detalle', requireAuth, requireRole(['DIRECTOR', 'JEFE_DEPARTAMENTO']), async (req, res) => {
  const { cargaId } = req.params;
  const { materia_id, docente_id, departamento_id, tipo_grupo, numero_grupo, version } = req.body;
  const user = req.session.user;

  if (!['TEORICO', 'LABORATORIO'].includes(tipo_grupo)) {
    return res.status(400).json({ error: 'Tipo de grupo inválido. Solo se permite TEORICO (4h) o LABORATORIO (2h).' });
  }
  const horasNuevas = tipo_grupo === 'TEORICO' ? 4 : 2; // RN-09

  const estadoRes = await pool.query(
    `SELECT ca.*, c.estado AS ciclo_estado
     FROM cargas_academicas ca
     JOIN ciclos_academicos c ON ca.ciclo_id = c.id
     WHERE ca.id = $1 AND ca.escuela_id = $2`,
    [cargaId, user.escuela_id]
  );

  if (estadoRes.rowCount === 0) return res.status(404).json({ error: 'Carga no encontrada.' });
  const carga = estadoRes.rows[0];

  // RN-01 / RN-05: Ciclo cerrado
  if (carga.ciclo_estado === 'CERRADO' || carga.estado === 'CERRADA') {
    return res.status(403).json({ error: 'El ciclo académico está CERRADO. Vista de solo lectura definitiva.' });
  }

  // RN-04: Oficializada solo edita Director
  const esDirector = user.roles.includes('DIRECTOR');
  if (carga.estado === 'OFICIALIZADO' && !esDirector) {
    return res.status(403).json({ error: 'La carga está OFICIALIZADA. Solo el Director puede modificarla (RN-04).' });
  }

  // RN-17: Control de concurrencia optimista
  if (version !== undefined && Number(version) !== Number(carga.version)) {
    return res.status(409).json({
      error: 'Otro usuario modificó la carga mientras usted editaba (RN-17). Recargue la vista antes de guardar.'
    });
  }

  // RN-14: Verificar docente adscrito a la escuela
  const docRes = await pool.query(
    'SELECT * FROM docentes_locales WHERE id = $1 AND escuela_id = $2 AND activo = TRUE',
    [docente_id, user.escuela_id]
  );
  if (docRes.rowCount === 0) {
    return res.status(400).json({ error: 'El docente seleccionado no pertenece a esta escuela (RN-14).' });
  }
  const docente = docRes.rows[0];

  // RN-10 & RN-18: Volver a consultar en tiempo real al Sistema de Procesos de Grado justo antes de guardar
  let procesosGrado = 0;
  try {
    procesosGrado = await consultarProcesosGrado(docente_id);
  } catch (err) {
    return res.status(503).json({
      error: 'No se pudo verificar los procesos de grado en tiempo real (INT-03 / RN-18). Guardado cancelado por seguridad.'
    });
  }

  // RN-08 & RN-10: Calcular horas actuales + procesos de grado + nueva asignación <= 14
  const horasActualesRes = await pool.query(
    'SELECT COALESCE(SUM(horas_asignadas), 0)::int AS total FROM detalle_carga WHERE carga_id = $1 AND docente_id = $2',
    [cargaId, docente_id]
  );
  const horasActuales = horasActualesRes.rows[0].total;
  const horasGrado = procesosGrado * 2;
  const totalResultante = horasActuales + horasGrado + horasNuevas;

  if (totalResultante > 14) {
    return res.status(400).json({
      error: `Límite excedido (RN-08/RN-10): ${docente.nombre} tendría ${totalResultante}h (${horasActuales}h clase + ${horasGrado}h por ${procesosGrado} proceso(s) de grado + ${horasNuevas}h nuevas). El máximo permitido es 14h.`
    });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const insertRes = await client.query(
      `INSERT INTO detalle_carga (carga_id, materia_id, docente_id, docente_nombre, departamento_id, tipo_grupo, numero_grupo, horas_asignadas)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [cargaId, materia_id, docente_id, docente.nombre, departamento_id || docente.departamento_id, tipo_grupo, numero_grupo, horasNuevas]
    );

    await client.query('UPDATE cargas_academicas SET version = version + 1 WHERE id = $1', [cargaId]);
    await client.query('COMMIT');

    const accion = carga.estado === 'OFICIALIZADO' ? 'MODIFICACION_POST_OFICIALIZACION' : 'AGREGAR_ASIGNACION';
    await registrarAuditoria(
      user.id, accion, 'detalle_carga', insertRes.rows[0].id,
      `Asignado ${docente.nombre} a materia ID ${materia_id} (${tipo_grupo} G${numero_grupo} = ${horasNuevas}h)`, req.ip
    );

    res.json(insertRes.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Ese grupo y tipo de grupo ya está asignado a otro docente (RN-15).' });
    }
    res.status(500).json({ error: 'Error al guardar la asignación.' });
  } finally {
    client.release();
  }
});

// Eliminar asignación (CU-02/FA-3a)
app.delete('/api/v1/carga/:cargaId/detalle/:detalleId', requireAuth, requireRole(['DIRECTOR', 'JEFE_DEPARTAMENTO']), async (req, res) => {
  const { cargaId, detalleId } = req.params;
  const user = req.session.user;

  const estadoRes = await pool.query(
    `SELECT ca.*, c.estado AS ciclo_estado
     FROM cargas_academicas ca
     JOIN ciclos_academicos c ON ca.ciclo_id = c.id
     WHERE ca.id = $1 AND ca.escuela_id = $2`,
    [cargaId, user.escuela_id]
  );

  if (estadoRes.rowCount === 0) return res.status(404).json({ error: 'Carga no encontrada.' });
  const carga = estadoRes.rows[0];

  if (carga.ciclo_estado === 'CERRADO' || carga.estado === 'CERRADA') {
    return res.status(403).json({ error: 'El ciclo está CERRADO.' });
  }
  if (carga.estado === 'OFICIALIZADO' && !user.roles.includes('DIRECTOR')) {
    return res.status(403).json({ error: 'La carga está OFICIALIZADA. Solo el Director puede eliminar asignaciones.' });
  }

  await pool.query('DELETE FROM detalle_carga WHERE id = $1 AND carga_id = $2', [detalleId, cargaId]);
  await pool.query('UPDATE cargas_academicas SET version = version + 1 WHERE id = $1', [cargaId]);
  await registrarAuditoria(user.id, 'ELIMINAR_ASIGNACION', 'detalle_carga', detalleId, `Eliminada línea ${detalleId}`, req.ip);

  res.json({ mensaje: 'Asignación eliminada.' });
});

// CU-03: Oficializar carga académica (Solo Director, con al menos 1 asignación - RN-16)
app.post('/api/v1/carga/:cargaId/oficializar', requireAuth, requireRole(['DIRECTOR']), async (req, res) => {
  const { cargaId } = req.params;
  const user = req.session.user;

  // RN-16: Verificar que exista al menos una asignación
  const countRes = await pool.query('SELECT COUNT(*)::int AS total FROM detalle_carga WHERE carga_id = $1', [cargaId]);
  if (countRes.rows[0].total === 0) {
    return res.status(400).json({ error: 'No se puede oficializar una carga vacía (RN-16). Agregue al menos una asignación.' });
  }

  const result = await pool.query(
    `UPDATE cargas_academicas ca
     SET estado = 'OFICIALIZADO', oficializado_por = $1, fecha_oficializacion = CURRENT_TIMESTAMP, version = version + 1
     FROM ciclos_academicos c
     WHERE ca.ciclo_id = c.id AND ca.id = $2 AND ca.escuela_id = $3 AND c.estado = 'ABIERTO'
     RETURNING ca.*`,
    [user.id, cargaId, user.escuela_id]
  );

  if (result.rowCount === 0) {
    return res.status(400).json({ error: 'No se pudo oficializar (verifique que el ciclo siga abierto).' });
  }

  await registrarAuditoria(user.id, 'OFICIALIZAR_CARGA', 'cargas_academicas', cargaId, 'Carga oficializada por Director', req.ip);
  res.json(result.rows[0]);
});

// CU-12: Mi carga vigente como Docente (RN-19: SOLO cargas Oficializadas)
app.get('/api/v1/carga/mi-carga', requireAuth, requireRole(['DOCENTE']), async (req, res) => {
  const user = req.session.user;
  const result = await pool.query(
    `SELECT d.*, m.codigo AS materia_codigo, m.nombre AS materia_nombre, m.uv,
            ca.estado AS estado_carga, c.nombre AS ciclo_nombre, c.anio, c.numero_ciclo, c.estado AS estado_ciclo
     FROM detalle_carga d
     JOIN materias_plan m ON d.materia_id = m.id
     JOIN cargas_academicas ca ON d.carga_id = ca.id
     JOIN ciclos_academicos c ON ca.ciclo_id = c.id
     WHERE d.docente_id = $1
       AND c.estado = 'ABIERTO'
       AND ca.estado = 'OFICIALIZADO'
     ORDER BY m.codigo, d.tipo_grupo, d.numero_grupo`,
    [user.id]
  );
  res.json(result.rows);
});

// CU-07: Historial de ciclos cerrados en solo lectura (según rol y RN-19)
app.get('/api/v1/historial/ciclos-cerrados', requireAuth, async (req, res) => {
  const user = req.session.user;
  const facultadId = user.facultad_id || 'FIA';

  const ciclosRes = await pool.query(
    `SELECT * FROM ciclos_academicos WHERE facultad_id = $1 AND estado = 'CERRADO' ORDER BY id DESC`,
    [facultadId]
  );
  res.json(ciclosRes.rows);
});

app.get('/api/v1/historial/ciclos-cerrados/:cicloId', requireAuth, async (req, res) => {
  const { cicloId } = req.params;
  const user = req.session.user;

  // RN-19: Solo se muestran cargas que fueron oficializadas antes del cierre (oficializado_por IS NOT NULL)
  if (user.roles.includes('VICEDECANO')) {
    const resVic = await pool.query(
      `SELECT d.*, m.codigo AS materia_codigo, m.nombre AS materia_nombre, ca.escuela_id
       FROM detalle_carga d
       JOIN materias_plan m ON d.materia_id = m.id
       JOIN cargas_academicas ca ON d.carga_id = ca.id
       WHERE ca.ciclo_id = $1 AND ca.oficializado_por IS NOT NULL
       ORDER BY ca.escuela_id, m.codigo`,
      [cicloId]
    );
    return res.json(resVic.rows);
  }

  if (user.roles.includes('DIRECTOR')) {
    const resDir = await pool.query(
      `SELECT d.*, m.codigo AS materia_codigo, m.nombre AS materia_nombre, ca.escuela_id
       FROM detalle_carga d
       JOIN materias_plan m ON d.materia_id = m.id
       JOIN cargas_academicas ca ON d.carga_id = ca.id
       WHERE ca.ciclo_id = $1 AND ca.escuela_id = $2 AND ca.oficializado_por IS NOT NULL
       ORDER BY m.codigo`,
      [cicloId, user.escuela_id]
    );
    return res.json(resDir.rows);
  }

  // Docente o Jefe de Departamento: solo sus asignaciones oficializadas en ese ciclo cerrado
  const resDoc = await pool.query(
    `SELECT d.*, m.codigo AS materia_codigo, m.nombre AS materia_nombre, ca.escuela_id
     FROM detalle_carga d
     JOIN materias_plan m ON d.materia_id = m.id
     JOIN cargas_academicas ca ON d.carga_id = ca.id
     WHERE ca.ciclo_id = $1 AND d.docente_id = $2 AND ca.oficializado_por IS NOT NULL
     ORDER BY m.codigo`,
    [cicloId, user.id]
  );
  res.json(resDoc.rows);
});

// =========================================================================
// CU-04: APIs RESTFUL OFRECIDAS A SISTEMAS EXTERNOS (INT-04, INT-05, INT-06)
// =========================================================================

// INT-04 (RF-11): Carga oficializada de todos los docentes de un ciclo o escuela
app.get('/api/v1/externo/cargas', requireM2M, async (req, res) => {
  const { ciclo_id, escuela_id } = req.query;
  try {
    let query = `
      SELECT d.docente_id, d.docente_nombre, ca.escuela_id, c.id AS ciclo_id, c.nombre AS ciclo_nombre,
             SUM(CASE WHEN d.tipo_grupo = 'TEORICO' THEN d.horas_asignadas ELSE 0 END)::int AS horas_teoricas,
             SUM(CASE WHEN d.tipo_grupo = 'LABORATORIO' THEN d.horas_asignadas ELSE 0 END)::int AS horas_laboratorio,
             SUM(d.horas_asignadas)::int AS total_horas
      FROM detalle_carga d
      JOIN cargas_academicas ca ON d.carga_id = ca.id
      JOIN ciclos_academicos c ON ca.ciclo_id = c.id
      WHERE ca.oficializado_por IS NOT NULL
    `;
    const params = [];
    if (ciclo_id) {
      params.push(ciclo_id);
      query += ` AND c.id = $${params.length}`;
    } else {
      query += ` AND c.estado = 'ABIERTO'`;
    }
    if (escuela_id) {
      params.push(escuela_id);
      query += ` AND ca.escuela_id = $${params.length}`;
    }
    query += ` GROUP BY d.docente_id, d.docente_nombre, ca.escuela_id, c.id, c.nombre ORDER BY d.docente_nombre`;

    const result = await pool.query(query, params);
    res.json({ total_docentes: result.rowCount, cargas: result.rows });
  } catch (err) {
    res.status(503).json({ error: 'Servicio de base de datos no disponible (EF-03).' });
  }
});

// INT-05 (RF-16): Carga oficializada de un solo docente (RN-20: 0h si sin carga, 404 si no existe)
app.get('/api/v1/externo/docentes/:docenteId/carga', requireM2M, async (req, res) => {
  const { docenteId } = req.params;
  try {
    const docRes = await pool.query('SELECT * FROM docentes_locales WHERE id = $1', [docenteId]);
    if (docRes.rowCount === 0) {
      return res.status(404).json({ error: 'Docente no encontrado en los registros institucionales (RN-20).' });
    }

    const detRes = await pool.query(
      `SELECT m.codigo, m.nombre AS materia, d.tipo_grupo, d.numero_grupo, d.horas_asignadas
       FROM detalle_carga d
       JOIN materias_plan m ON d.materia_id = m.id
       JOIN cargas_academicas ca ON d.carga_id = ca.id
       JOIN ciclos_academicos c ON ca.ciclo_id = c.id
       WHERE d.docente_id = $1 AND c.estado = 'ABIERTO' AND ca.estado = 'OFICIALIZADO'`,
      [docenteId]
    );

    const totalHoras = detRes.rows.reduce((acc, r) => acc + r.horas_asignadas, 0);
    res.json({
      docente: docRes.rows[0],
      total_horas: totalHoras,
      asignaciones: detRes.rows
    });
  } catch (err) {
    res.status(503).json({ error: 'Base de datos no disponible (EF-03).' });
  }
});

// INT-06 (RF-17): Lista de docentes elegibles para trabajo de grado (< 14 horas-clase oficializadas - RN-11)
app.get('/api/v1/externo/docentes-elegibles', requireM2M, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT dl.id, dl.nombre, dl.email, dl.escuela_id, dl.departamento_id,
              COALESCE(SUM(d.horas_asignadas), 0)::int AS horas_oficializadas
       FROM docentes_locales dl
       LEFT JOIN cargas_academicas ca ON ca.escuela_id = dl.escuela_id AND ca.estado = 'OFICIALIZADO'
       LEFT JOIN ciclos_academicos c ON ca.ciclo_id = c.id AND c.estado = 'ABIERTO'
       LEFT JOIN detalle_carga d ON d.carga_id = ca.id AND d.docente_id = dl.id
       WHERE dl.activo = TRUE
       GROUP BY dl.id, dl.nombre, dl.email, dl.escuela_id, dl.departamento_id
       HAVING COALESCE(SUM(d.horas_asignadas), 0) < 14
       ORDER BY horas_oficializadas ASC, dl.nombre ASC`
    );
    res.json({
      criterio: 'Horas de carga oficializada estrictamente menores a 14 (RN-11)',
      total_elegibles: result.rowCount,
      docentes_elegibles: result.rows
    });
  } catch (err) {
    res.status(503).json({ error: 'Base de datos no disponible (EF-03).' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor ${process.env.NODE_NAME} escuchando en puerto ${PORT}`);
});