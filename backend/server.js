const express = require('express');
const session = require('express-session');
const { createClient } = require('redis');
const RedisStore = require('connect-redis').default;
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const app = express();
app.use(express.json());

// 1. Conexión a PostgreSQL
const pool = new Pool({
  connectionString: process.env.DB_URL
});

// 2. Conexión a Redis para Sesiones Compartidas y Caché M2M
const redisClient = createClient({ url: process.env.REDIS_URL || 'redis://redis:6379' });
redisClient.on('error', (err) => console.error('Error en Redis:', err));

(async () => {
  await redisClient.connect();
  console.log(`[${process.env.NODE_NAME}] Conectado a Redis y listo`);
})();

app.use(session({
  store: new RedisStore({ client: redisClient }),
  secret: process.env.JWT_SECRET || 'secreto_compartido_ecosistema_ues_2026',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 8 * 3600 * 1000 }
}));

const JWT_SECRET = process.env.JWT_SECRET || 'secreto_compartido_ecosistema_ues_2026';
const MOCK_URL = process.env.MOCK_ECOSISTEMA_URL || 'http://mock-ecosistema:4000';

// Helper: Registrar acción en bitácora de auditoría
async function registrarAuditoria(usuarioId, accion, entidad, entidadId, detalle, ip) {
  await pool.query(
    `INSERT INTO bitacora_auditoria (usuario_id, accion, entidad, entidad_id, detalle, ip_origen)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [usuarioId, accion, entidad, entidadId, detalle, ip]
  );
}

// Helper: Obtener Token M2M (Client Credentials) cacheado en Redis
async function obtenerTokenM2M() {
  let token = await redisClient.get('m2m_token_ecosistema');
  if (token) return token;

  const resp = await fetch(`${MOCK_URL}/idp/oauth/token`, {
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

// Middleware: Verificar sesión activa
function requireAuth(req, res, next) {
  if (!req.session.user) {
    return res.status(401).json({ error: 'No autenticado. Inicie sesión mediante el IdP.' });
  }
  next();
}

// Middleware: Verificar rol específico
function requireRole(rolesPermitidos) {
  return (req, res, next) => {
    const userRoles = req.session.user?.roles || [];
    const autorizado = rolesPermitidos.some(r => userRoles.includes(r));
    if (!autorizado) {
      return res.status(403).json({ error: `Acceso denegado. Se requiere rol: ${rolesPermitidos.join(' o ')}` });
    }
    next();
  };
}

// =========================================================================
// ENDPOINTS DE AUTENTICACIÓN Y NODO (Aprovisionamiento JIT)
// =========================================================================

app.post('/api/v1/auth/callback', async (req, res) => {
  try {
    const { token } = req.body;
    const payload = jwt.verify(token, JWT_SECRET);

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
        JSON.stringify(payload.roles),
        payload.facultad_id,
        payload.escuela_id,
        payload.departamento_id
      ]
    );

    req.session.user = payload;
    res.json({
      mensaje: 'Sesión iniciada correctamente',
      user: payload,
      nodo: process.env.NODE_NAME,
      ip: process.env.NODE_IP
    });
  } catch (err) {
    console.error(err);
    res.status(401).json({ error: 'Token del IdP inválido o expirado' });
  }
});

app.get('/api/v1/auth/me', (req, res) => {
  res.json({
    authenticated: !!req.session.user,
    user: req.session.user || null,
    nodo: process.env.NODE_NAME || 'Nodo-01',
    ip: process.env.NODE_IP || '127.0.0.1'
  });
});

app.post('/api/v1/auth/logout', (req, res) => {
  req.session.destroy();
  res.json({ mensaje: 'Sesión cerrada' });
});

// =========================================================================
// ENDPOINTS DE CATÁLOGOS (Local + Consumo M2M a Registro de Personas)
// =========================================================================

app.get('/api/v1/catalogos', requireAuth, async (req, res) => {
  try {
    const escuelaId = req.session.user.escuela_id || 'EISI';
    const materiasRes = await pool.query(
      'SELECT * FROM materias_plan WHERE escuela_id = $1 ORDER BY ciclo_pensum, codigo',
      [escuelaId]
    );

    const m2mToken = await obtenerTokenM2M();
    const [deptosResp, docentesResp] = await Promise.all([
      fetch(`${MOCK_URL}/registro/departamentos?escuela_id=${escuelaId}`, {
        headers: { Authorization: `Bearer ${m2mToken}` }
      }),
      fetch(`${MOCK_URL}/registro/docentes?escuela_id=${escuelaId}`, {
        headers: { Authorization: `Bearer ${m2mToken}` }
      })
    ]);

    const departamentos = await deptosResp.json();
    const docentes = await docentesResp.json();

    res.json({
      materias: materiasRes.rows,
      departamentos,
      docentes
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error cargando catálogos del ecosistema' });
  }
});

// =========================================================================
// ENDPOINTS DE CICLO ACADÉMICO (Vicedecano de Facultad)
// =========================================================================

app.get('/api/v1/ciclos', requireAuth, async (req, res) => {
  const facultadId = req.session.user.facultad_id;
  const result = await pool.query(
    'SELECT * FROM ciclos_academicos WHERE facultad_id = $1 ORDER BY id DESC',
    [facultadId]
  );
  res.json(result.rows);
});

app.post('/api/v1/ciclos/aperturar', requireAuth, requireRole(['VICEDECANO']), async (req, res) => {
  const { anio, numero_ciclo } = req.body;
  const user = req.session.user;

  try {
    const result = await pool.query(
      `INSERT INTO ciclos_academicos (facultad_id, anio, numero_ciclo, estado, abierto_por)
       VALUES ($1, $2, $3, 'ABIERTO', $4) RETURNING *`,
      [user.facultad_id, anio, numero_ciclo, user.id]
    );

    await registrarAuditoria(
      user.id, 'APERTURAR_CICLO', 'ciclos_academicos', result.rows[0].id,
      `Ciclo ${numero_ciclo}-${anio} aperturado para ${user.facultad_id}`, req.ip
    );

    res.json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Ya existe un ciclo ABIERTO en esta facultad. Debe cerrarlo antes de abrir otro.' });
    }
    res.status(500).json({ error: 'Error al aperturar ciclo' });
  }
});

app.post('/api/v1/ciclos/:id/cerrar', requireAuth, requireRole(['VICEDECANO']), async (req, res) => {
  const { id } = req.params;
  const user = req.session.user;

  const result = await pool.query(
    `UPDATE ciclos_academicos
     SET estado = 'CERRADO', fecha_cierre = CURRENT_TIMESTAMP, cerrado_por = $1
     WHERE id = $2 AND facultad_id = $3 AND estado = 'ABIERTO' RETURNING *`,
    [user.id, id, user.facultad_id]
  );

  if (result.rowCount === 0) {
    return res.status(400).json({ error: 'El ciclo no existe o ya se encuentra cerrado.' });
  }

  await registrarAuditoria(
    user.id, 'CERRAR_CICLO', 'ciclos_academicos', id,
    `Ciclo ID ${id} cerrado por Vicedecano`, req.ip
  );

  res.json(result.rows[0]);
});

// =========================================================================
// ENDPOINTS DE CARGA ACADÉMICA (Director, Jefe Depto y Docente)
// =========================================================================

app.get('/api/v1/carga/activa', requireAuth, async (req, res) => {
  const user = req.session.user;
  const cicloRes = await pool.query(
    `SELECT * FROM ciclos_academicos WHERE facultad_id = $1 ORDER BY id DESC LIMIT 1`,
    [user.facultad_id]
  );

  const ciclo = cicloRes.rows[0] || null;
  if (!ciclo || !user.escuela_id) {
    return res.json({ ciclo, carga: null, detalles: [] });
  }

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

app.post('/api/v1/carga/crear', requireAuth, requireRole(['DIRECTOR']), async (req, res) => {
  const user = req.session.user;
  const cicloRes = await pool.query(
    `SELECT * FROM ciclos_academicos WHERE facultad_id = $1 AND estado = 'ABIERTO'`,
    [user.facultad_id]
  );

  if (cicloRes.rowCount === 0) {
    return res.status(400).json({ error: 'No hay ningún ciclo ABIERTO por el Vicedecano.' });
  }

  const ciclo = cicloRes.rows[0];
  try {
    const cargaRes = await pool.query(
      `INSERT INTO cargas_academicas (escuela_id, ciclo_id, estado, creado_por)
       VALUES ($1, $2, 'BORRADOR', $3) RETURNING *`,
      [user.escuela_id, ciclo.id, user.id]
    );

    await registrarAuditoria(
      user.id, 'CREAR_CARGA', 'cargas_academicas', cargaRes.rows[0].id,
      `Carga inicializada para ${user.escuela_id} en ciclo ${ciclo.numero_ciclo}-${ciclo.anio}`, req.ip
    );

    res.json(cargaRes.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Ya existe una asignación de carga para esta escuela en el ciclo activo.' });
    }
    res.status(500).json({ error: 'Error al crear la carga académica' });
  }
});

app.post('/api/v1/carga/:cargaId/detalle', requireAuth, requireRole(['DIRECTOR', 'JEFE_DEPARTAMENTO']), async (req, res) => {
  const { cargaId } = req.params;
  const { materia_id, docente_id, docente_nombre, departamento_id, tipo_grupo, numero_grupo, horas_asignadas } = req.body;
  const user = req.session.user;

  const estadoRes = await pool.query(
    `SELECT ca.*, c.estado AS ciclo_estado
     FROM cargas_academicas ca
     JOIN ciclos_academicos c ON ca.ciclo_id = c.id
     WHERE ca.id = $1 AND ca.escuela_id = $2`,
    [cargaId, user.escuela_id]
  );

  if (estadoRes.rowCount === 0) return res.status(404).json({ error: 'Carga no encontrada' });
  const carga = estadoRes.rows[0];

  if (carga.ciclo_estado === 'CERRADO') {
    return res.status(403).json({ error: 'El ciclo académico está CERRADO. No se permiten modificaciones.' });
  }

  const esDirector = user.roles.includes('DIRECTOR');
  if (carga.estado === 'OFICIALIZADO' && !esDirector) {
    return res.status(403).json({ error: 'La carga ya fue OFICIALIZADA. Solo el Director de Escuela puede realizar cambios.' });
  }

  try {
    const insertRes = await pool.query(
      `INSERT INTO detalle_carga (carga_id, materia_id, docente_id, docente_nombre, departamento_id, tipo_grupo, numero_grupo, horas_asignadas)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [cargaId, materia_id, docente_id, docente_nombre, departamento_id, tipo_grupo, numero_grupo, horas_asignadas || 4]
    );

    const accion = carga.estado === 'OFICIALIZADO' ? 'MODIFICACION_POST_OFICIALIZACION' : 'AGREGAR_ASIGNACION';
    await registrarAuditoria(
      user.id, accion, 'detalle_carga', insertRes.rows[0].id,
      `Asignado ${docente_nombre} a materia ID ${materia_id} (${tipo_grupo} G${numero_grupo})`, req.ip
    );

    res.json(insertRes.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Ese grupo y tipo de grupo ya está asignado para esa materia.' });
    }
    res.status(500).json({ error: 'Error al guardar asignación' });
  }
});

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

  if (estadoRes.rowCount === 0) return res.status(404).json({ error: 'Carga no encontrada' });
  const carga = estadoRes.rows[0];

  if (carga.ciclo_estado === 'CERRADO') {
    return res.status(403).json({ error: 'El ciclo está CERRADO.' });
  }

  const esDirector = user.roles.includes('DIRECTOR');
  if (carga.estado === 'OFICIALIZADO' && !esDirector) {
    return res.status(403).json({ error: 'La carga está OFICIALIZADA. Solo el Director puede eliminar asignaciones.' });
  }

  await pool.query('DELETE FROM detalle_carga WHERE id = $1 AND carga_id = $2', [detalleId, cargaId]);
  await registrarAuditoria(user.id, 'ELIMINAR_ASIGNACION', 'detalle_carga', detalleId, `Eliminada línea ${detalleId}`, req.ip);
  res.json({ mensaje: 'Asignación eliminada' });
});

app.post('/api/v1/carga/:cargaId/oficializar', requireAuth, requireRole(['DIRECTOR']), async (req, res) => {
  const { cargaId } = req.params;
  const user = req.session.user;

  const result = await pool.query(
    `UPDATE cargas_academicas ca
     SET estado = 'OFICIALIZADO', oficializado_por = $1, fecha_oficializacion = CURRENT_TIMESTAMP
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

app.get('/api/v1/carga/mi-carga', requireAuth, requireRole(['DOCENTE']), async (req, res) => {
  const user = req.session.user;
  const result = await pool.query(
    `SELECT d.*, m.codigo AS materia_codigo, m.nombre AS materia_nombre, m.uv,
            ca.estado AS estado_carga, c.anio, c.numero_ciclo, c.estado AS estado_ciclo
     FROM detalle_carga d
     JOIN materias_plan m ON d.materia_id = m.id
     JOIN cargas_academicas ca ON d.carga_id = ca.id
     JOIN ciclos_academicos c ON ca.ciclo_id = c.id
     WHERE d.docente_id = $1
     ORDER BY c.id DESC, m.codigo`,
    [user.id]
  );
  res.json(result.rows);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor ${process.env.NODE_NAME} escuchando en puerto ${PORT}`);
});