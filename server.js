require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');
const admin = require('firebase-admin');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// 1. Conexión a Supabase (PostgreSQL)
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// 2. Conexión a Firebase Firestore (Local o Secret File en Render)
const renderSecretPath = '/etc/secrets/firebase-key.json';
const localKeyPath = path.join(__dirname, 'firebase-key.json');
const serviceAccountPath = fs.existsSync(renderSecretPath) ? renderSecretPath : localKeyPath;

if (!admin.apps.length) {
  const serviceAccount = require(serviceAccountPath);
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}
const db = admin.firestore();

// Middleware de seguridad por rol
function soloAdmin(req, res, next) {
  const rol = req.headers['x-rol'];
  if (rol !== 'admin') {
    return res.status(403).json({ error: 'Acceso denegado: se requiere rol de administrador.' });
  }
  next();
}

// ==================== AUTENTICACIÓN Y ROLES ====================

// Iniciar sesión consultando la tabla usuarios en Supabase
app.post('/api/login', async (req, res) => {
  try {
    const { correo } = req.body;
    if (!correo) return res.status(400).json({ error: 'Ingresa un correo electrónico' });

    const { data, error } = await supabase
      .from('usuarios')
      .select('usuario_id, nombre, correo, rol')
      .eq('correo', correo.trim().toLowerCase())
      .single();

    if (error || !data) {
      return res.status(401).json({ error: 'Correo no registrado. Crea una cuenta en la pestaña Registro.' });
    }

    res.json({ usuario: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Registrar nuevo cliente en Supabase
app.post('/api/registro', async (req, res) => {
  try {
    const { nombre, correo } = req.body;
    if (!nombre || !correo) {
      return res.status(400).json({ error: 'Nombre y correo son obligatorios' });
    }

    const { data, error } = await supabase
      .from('usuarios')
      .insert([{
        nombre: nombre.trim(),
        correo: correo.trim().toLowerCase(),
        rol: 'cliente'
      }])
      .select('usuario_id, nombre, correo, rol')
      .single();

    if (error) {
      if (error.code === '23505') {
        return res.status(400).json({ error: 'Ese correo ya está registrado. Inicia sesión.' });
      }
      throw error;
    }

    res.status(201).json({ usuario: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== CRUD HÍBRIDO (SQL + NOSQL) ====================

// LEER: Combina productos (Supabase) + fichas y reseñas (Firestore)
app.get('/api/productos', async (req, res) => {
  try {
    const { data: productos, error } = await supabase
      .from('productos')
      .select('*')
      .order('producto_id', { ascending: true });

    if (error) throw error;

    const fichasSnap = await db.collection('fichas_productos').get();
    const fichasMap = {};
    fichasSnap.forEach(doc => { fichasMap[doc.id] = doc.data(); });

    const resenasSnap = await db.collection('resenas_productos').get();
    const resenasMap = {};
    resenasSnap.forEach(doc => { resenasMap[doc.id] = doc.data().comentarios || []; });

    const resultado = productos.map(p => ({
      ...p,
      ficha: fichasMap[p.producto_id] || { descripcion: '', detalles: {}, fotos: [] },
      comentarios: resenasMap[p.producto_id] || []
    }));

    res.json(resultado);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// CREAR: Inserta en Supabase y crea ficha en Firestore (Solo Admin)
app.post('/api/productos', soloAdmin, async (req, res) => {
  try {
    const { producto_id, nombre, precio, stock, descripcion, color, garantia, foto } = req.body;

    const { error: sqlError } = await supabase
      .from('productos')
      .insert([{
        producto_id,
        nombre,
        precio: Number(precio),
        stock: Number(stock)
      }]);

    if (sqlError) throw sqlError;

    await db.collection('fichas_productos').doc(producto_id).set({
      descripcion: descripcion || '',
      detalles: {
        color: color || 'Estándar',
        garantia: garantia || '12 meses'
      },
      fotos: foto ? [foto] : []
    });

    res.status(201).json({ mensaje: 'Producto creado en ambas bases de datos' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ACTUALIZAR: Actualiza precio/stock en Supabase y descripción en Firestore (Solo Admin)
app.put('/api/productos/:id', soloAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { precio, stock, descripcion } = req.body;

    const { error: sqlError } = await supabase
      .from('productos')
      .update({ precio: Number(precio), stock: Number(stock) })
      .eq('producto_id', id);

    if (sqlError) throw sqlError;

    await db.collection('fichas_productos').doc(id).set(
      { descripcion: descripcion || '' },
      { merge: true }
    );

    res.json({ mensaje: 'Producto actualizado correctamente' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ELIMINAR: Borra en Supabase y limpia documentos en Firestore (Solo Admin)
app.delete('/api/productos/:id', soloAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    const { error: sqlError } = await supabase
      .from('productos')
      .delete()
      .eq('producto_id', id);

    if (sqlError) throw sqlError;

    await db.collection('fichas_productos').doc(id).delete();
    await db.collection('resenas_productos').doc(id).delete();

    res.json({ mensaje: 'Producto eliminado de Supabase y Firestore' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// COMPRAR: Descuenta stock y registra venta + detalle_venta en Supabase
app.post('/api/comprar', async (req, res) => {
  try {
    const { producto_id, usuario_id } = req.body;

    const { data: prod, error: prodErr } = await supabase
      .from('productos')
      .select('precio, stock')
      .eq('producto_id', producto_id)
      .single();

    if (prodErr || !prod) return res.status(404).json({ error: 'Producto no encontrado' });
    if (prod.stock <= 0) return res.status(400).json({ error: 'Sin stock disponible' });

    const nuevoStock = prod.stock - 1;
    await supabase
      .from('productos')
      .update({ stock: nuevoStock })
      .eq('producto_id', producto_id);

    const ventaId = `V-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const total = Number(prod.precio);

    const { error: ventaErr } = await supabase
      .from('ventas')
      .insert([{
        venta_id: ventaId,
        usuario_id,
        total,
        fecha: new Date().toISOString()
      }]);

    if (ventaErr) throw ventaErr;

    const { error: detErr } = await supabase
      .from('detalle_venta')
      .insert([{
        venta_id: ventaId,
        producto_id,
        cantidad: 1,
        subtotal: total
      }]);

    if (detErr) throw detErr;

    res.json({ mensaje: 'Compra registrada', venta_id: ventaId, stock_restante: nuevoStock });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// RESEÑAR: Agrega comentario al arreglo en Firestore con arrayUnion
app.post('/api/resenas/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { cliente, calificacion, texto } = req.body;

    await db.collection('resenas_productos').doc(id).set({
      comentarios: admin.firestore.FieldValue.arrayUnion({
        cliente: cliente || 'Cliente',
        calificacion: Number(calificacion),
        texto
      })
    }, { merge: true });

    res.status(201).json({ mensaje: 'Reseña guardada en Firestore' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor AURA corriendo en puerto ${PORT}`);
});