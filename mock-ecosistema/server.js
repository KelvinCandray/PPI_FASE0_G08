const express = require('express');
const jwt = require('jsonwebtoken');
const cors = require('cors');

const app = express();
app.use(express.json());
app.use(cors());

const JWT_SECRET = process.env.JWT_SECRET || 'secreto_compartido_ecosistema_ues_2026';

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
  }
];

const DEPARTAMENTOS = [
  { id: 'DEP-SW', escuela_id: 'EISI', nombre: 'Departamento de Desarrollo de Software' },
  { id: 'DEP-INF', escuela_id: 'EISI', nombre: 'Departamento de Redes e Infraestructura' }
];

app.get('/idp/perfiles-prueba', (req, res) => {
  res.json(USUARIOS_IDP);
});

app.post('/idp/login', (req, res) => {
  const { usuario_id } = req.body;
  const user = USUARIOS_IDP.find(u => u.id === usuario_id);
  if (!user) return res.status(401).json({ error: 'Usuario no encontrado en IdP' });

  const token = jwt.sign(user, JWT_SECRET, { expiresIn: '8h' });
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

app.get('/registro/departamentos', verificarM2M, (req, res) => {
  const { escuela_id } = req.query;
  const filtrados = escuela_id ? DEPARTAMENTOS.filter(d => d.escuela_id === escuela_id) : DEPARTAMENTOS;
  res.json(filtrados);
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

app.listen(4000, '0.0.0.0', () => {
  console.log('Simulador IdP y Registro de Personas activo en puerto 4000');
});