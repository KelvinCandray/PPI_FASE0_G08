const express = require('express');
const jwt = require('jsonwebtoken');
const cors = require('cors');

const app = express();
app.use(express.json());
app.use(cors());

const JWT_SECRET = process.env.JWT_SECRET || 'secreto_compartido_ecosistema_ues_2026';

// Usuarios del IdP (Incluye Administrador del Sistema - CU-06 / CU-10)
const USUARIOS_IDP = [
  {
    id: 'USR-001',
    nombre: 'Ing. Roberto Martínez (Vicedecano FIA)',
    email: 'vicedecano.fia@ues.edu.sv',
    roles: ['VICEDECANO'],
    facultad_id: 'FIA',
    escuela_id: null,
    departamento_id: null
  },
  {
    id: 'USR-002',
    nombre: 'Ing. Carlos Balmore (Director EISI)',
    email: 'director.eisi@ues.edu.sv',
    roles: ['DIRECTOR', 'DOCENTE'],
    facultad_id: 'FIA',
    escuela_id: 'EISI',
    departamento_id: 'DEP-SW'
  },
  {
    id: 'USR-003',
    nombre: 'Inga. María López (Jefa Depto. Desarrollo SW)',
    email: 'maria.lopez@ues.edu.sv',
    roles: ['JEFE_DEPARTAMENTO', 'DOCENTE'],
    facultad_id: 'FIA',
    escuela_id: 'EISI',
    departamento_id: 'DEP-SW'
  },
  {
    id: 'USR-004',
    nombre: 'Ing. Juan Pérez (Jefe Depto. Infraestructura)',
    email: 'juan.perez@ues.edu.sv',
    roles: ['JEFE_DEPARTAMENTO', 'DOCENTE'],
    facultad_id: 'FIA',
    escuela_id: 'EISI',
    departamento_id: 'DEP-INF'
  },
  {
    id: 'USR-005',
    nombre: 'Inga. Ana Gómez (Docente Tiempo Completo)',
    email: 'ana.gomez@ues.edu.sv',
    roles: ['DOCENTE'],
    facultad_id: 'FIA',
    escuela_id: 'EISI',
    departamento_id: 'DEP-SW'
  },
  {
    id: 'USR-006',
    nombre: 'Ing. Luis Hernández (Administrador de Sistema)',
    email: 'admin.sistemas@ues.edu.sv',
    roles: ['ADMINISTRADOR'],
    facultad_id: 'FIA',
    escuela_id: null,
    departamento_id: null
  }
];

// Catálogos Maestros Institucionales (INT-02)
const FACULTADES = [
  { id: 'FIA', nombre: 'Facultad de Ingeniería y Arquitectura' }
];

const ESCUELAS = [
  { id: 'EISI', facultad_id: 'FIA', nombre: 'Escuela de Ingeniería de Sistemas Informáticos', carrera: 'Ingeniería de Sistemas Informáticos' },
  { id: 'EII', facultad_id: 'FIA', nombre: 'Escuela de Ingeniería Industrial', carrera: 'Ingeniería Industrial' }
];

const DEPARTAMENTOS = [
  { id: 'DEP-SW', escuela_id: 'EISI', nombre: 'Departamento de Desarrollo de Software' },
  { id: 'DEP-INF', escuela_id: 'EISI', nombre: 'Departamento de Redes e Infraestructura' }
];

// Procesos de Grado activos por docente (INT-03: cada proceso descuenta 2h del tope de 14h)
const PROCESOS_GRADO_ACTIVOS = {
  'USR-002': 0,
  'USR-003': 1, // 1 proceso = 2h descontadas (máximo efectivo 12h clase)
  'USR-004': 0,
  'USR-005': 2  // 2 procesos = 4h descontadas (máximo efectivo 10h clase)
};

// --- ENDPOINTS IdP (INT-01) ---
app.get('/idp/perfiles-prueba', (req, res) => {
  res.json(USUARIOS_IDP);
});

app.post('/idp/login', (req, res) => {
  const { usuario_id } = req.body;
  const user = USUARIOS_IDP.find(u => u.id === usuario_id);
  if (!user) return res.status(401).json({ error: 'Usuario no encontrado en IdP' });

  const token = jwt.sign(user, JWT_SECRET, { expiresIn: '30m' });
  res.json({ token, user });
});

app.post('/idp/oauth/token', (req, res) => {
  const { client_id, client_secret } = req.body;
  if (client_id === 'carga-academica-client' && client_secret === 'secret-carga-123') {
    const m2mToken = jwt.sign({ sub: client_id, type: 'M2M' }, JWT_SECRET, { expiresIn: '1h' });
    return res.json({ access_token: m2mToken, token_type: 'Bearer', expires_in: 3600 });
  }
  res.status(401).json({ error: 'Credenciales M2M inválidas' });
});

function verificarM2M(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token M2M requerido' });
  }
  try {
    jwt.verify(auth.split(' ')[1], JWT_SECRET);
    next();
  } catch (e) {
    res.status(403).json({ error: 'Token M2M inválido o expirado' });
  }
}

// --- ENDPOINTS CATÁLOGOS INSTITUCIONALES (INT-02) ---
app.get('/registro/facultades', verificarM2M, (req, res) => {
  res.json(FACULTADES);
});

app.get('/registro/escuelas', verificarM2M, (req, res) => {
  res.json(ESCUELAS);
});

app.get('/registro/departamentos', verificarM2M, (req, res) => {
  const { escuela_id } = req.query;
  res.json(escuela_id ? DEPARTAMENTOS.filter(d => d.escuela_id === escuela_id) : DEPARTAMENTOS);
});

app.get('/registro/docentes', verificarM2M, (req, res) => {
  const { escuela_id } = req.query;
  const docentes = USUARIOS_IDP
    .filter(u => u.roles.includes('DOCENTE') && (!escuela_id || u.escuela_id === escuela_id))
    .map(({ id, nombre, email, escuela_id, departamento_id }) => ({
      id, nombre, email, escuela_id, departamento_id
    }));
  res.json(docentes);
});

// --- ENDPOINT SISTEMA DE PROCESOS DE GRADO (INT-03) ---
app.get('/grado/procesos-activos', verificarM2M, (req, res) => {
  const { docente_id } = req.query;
  if (!docente_id) return res.status(400).json({ error: 'docente_id requerido' });
  const cantidad = PROCESOS_GRADO_ACTIVOS[docente_id] ?? 0;
  res.json({ docente_id, procesos_activos: cantidad, horas_descontadas: cantidad * 2 });
});

app.listen(4000, '0.0.0.0', () => {
  console.log('Simulador IdP, Catálogos y Procesos de Grado activo en puerto 4000');
});