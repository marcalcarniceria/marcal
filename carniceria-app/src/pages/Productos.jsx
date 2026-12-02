import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../supabaseClient'
import { useAuth } from '../context/AuthContext'
import { SUCURSAL_ID } from '../config/sucursal'
import { validarImagen, subirImagen, borrarImagenAnterior } from '../lib/imagenesStorage'
import { ActualizarPreciosMasivo } from '../components/ActualizarPreciosMasivo'

const UNIDADES_COMUNES = ['Kilo', 'Unidad', 'Docena', 'Bandeja', 'Atado', 'Bolsa', 'Cajón']

// Mismos valores que el check constraint de productos.categoria (ver
// schema_categoria_productos.sql / schema_categoria_mas_productos.sql).
// '' (string vacío) es el valor del <select> para "Sin categoría", que se
// guarda como null -- la columna es nullable a propósito.
const CATEGORIAS = [
  { valor: '', etiqueta: 'Sin categoría' },
  { valor: 'carniceria', etiqueta: 'Carnicería' },
  { valor: 'verduleria', etiqueta: 'Verdulería' },
  { valor: 'mas_productos', etiqueta: 'Más productos' },
]

const FILAS_POR_PAGINA = 20

const FILTROS = [
  { valor: 'todos', etiqueta: 'Todos' },
  { valor: 'activos', etiqueta: 'Activos' },
  { valor: 'eliminados', etiqueta: 'Eliminados' },
  { valor: 'stock_bajo', etiqueta: 'Stock bajo' },
]

// Se calcula siempre al vuelo a partir de los dos números actuales -- nunca
// se guarda como campo aparte, para no tener que mantenerlo sincronizado a
// mano en cada compra/venta/transformación (mismo criterio que el saldo de
// clientes_fiados/proveedores).
function esStockBajo(producto) {
  return Number(producto.stock_actual_unidad_base) < Number(producto.stock_minimo)
}

// costo_vigente queda en 0 acá: el formulario (tanto al crear un producto
// como al editarlo) no tiene ningún campo de costo -- se actualiza solo al
// confirmar una compra a proveedor (ver confirmar_pedido_compra / Compras.jsx).
// Toda unidad de venta nueva arranca en costo 0 hasta la primera compra que
// la incluya.
function filaVacia() {
  return {
    id: null,
    nombre_unidad: '',
    factor_conversion_base: 1,
    costo_vigente: 0,
    precio_venta: 0,
    precio_promocional: '',
    precio_anterior: '',
    cantidad_promocion: '',
    precio_promocion_volumen: '',
  }
}

// Hasta 3 decimales: es el límite del check de schema_promocion_volumen.sql.
function cantidadPromocionParaGuardar(valor) {
  const numero = Math.round(Number(valor) * 1000) / 1000
  return numero > 0 ? numero : null
}

// Vacío o 0 = sin promo u oferta: se guarda null (ver schema_precio_promocional.sql
// y schema_precio_anterior.sql, que además rechazan 0/negativos del lado de la base).
function precioOpcionalParaGuardar(valor) {
  const numero = Number(valor)
  return numero > 0 ? numero : null
}

export function Productos() {
  const { usuario } = useAuth()
  const esDueno = usuario?.rol === 'dueño'

  const [productos, setProductos] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [filtro, setFiltro] = useState('todos')
  const [filtroCategoria, setFiltroCategoria] = useState('Todas')
  const [busqueda, setBusqueda] = useState('')
  const [pagina, setPagina] = useState(0)

  const [mostrarForm, setMostrarForm] = useState(false)
  const [editandoId, setEditandoId] = useState(null)
  const [nombre, setNombre] = useState('')
  const [stockInicial, setStockInicial] = useState('')
  const [stockMinimo, setStockMinimo] = useState('')
  const [categoria, setCategoria] = useState('')
  const [unidades, setUnidades] = useState([filaVacia()])
  const [unidadesEliminadas, setUnidadesEliminadas] = useState([])

  // Imagen: imagenUrlActual es la que ya está guardada (si se está
  // editando); imagenArchivo es un File nuevo recién elegido, todavía
  // sin subir; quitarImagen marca "borrar la que había" al guardar. Los
  // tres son independientes porque recién se resuelven en guardarProducto,
  // no al tocar el input (así una subida fallida nunca deja el form a
  // medio guardar).
  const [imagenUrlActual, setImagenUrlActual] = useState(null)
  const [imagenArchivo, setImagenArchivo] = useState(null)
  const [imagenPreview, setImagenPreview] = useState(null)
  const [imagenError, setImagenError] = useState(null)
  const [quitarImagen, setQuitarImagen] = useState(false)

  const [guardando, setGuardando] = useState(false)
  const [mensaje, setMensaje] = useState(null)

  // Actualización masiva de precios (solo dueño). Mensaje propio: `mensaje`
  // se muestra dentro del formulario de producto, que puede estar cerrado.
  const [mostrarMasivo, setMostrarMasivo] = useState(false)
  const [mensajeMasivo, setMensajeMasivo] = useState(null)

  async function fetchProductos() {
    setLoading(true)
    const { data, error } = await supabase
      .from('productos')
      .select('*, unidades_venta_producto(*)')
      .order('nombre')

    if (error) setError(error)
    else setProductos(data)
    setLoading(false)
  }

  async function cambiarActivo(producto) {
    setMensaje(null)
    const { error } = await supabase
      .from('productos')
      .update({ activo: !producto.activo })
      .eq('id', producto.id)

    if (error) {
      setMensaje({ tipo: 'error', texto: error.message })
      return
    }
    fetchProductos()
  }

  useEffect(() => {
    fetchProductos()
  }, [])

  // Solo las categorías que algún producto usa; los sin categoría (null) no
  // tienen opción propia y se ven en "Todas".
  const categoriasEnUso = useMemo(
    () => [...new Set(productos.map((p) => p.categoria).filter((c) => c != null))].sort(),
    [productos],
  )

  const productosFiltrados = useMemo(() => {
    let lista = productos
    if (filtroCategoria !== 'Todas') lista = lista.filter((p) => p.categoria === filtroCategoria)

    switch (filtro) {
      case 'activos':
        lista = lista.filter((p) => p.activo !== false)
        break
      case 'eliminados':
        lista = lista.filter((p) => p.activo === false)
        break
      case 'stock_bajo':
        lista = lista.filter(esStockBajo)
        break
      default:
        break
    }

    const buscado = busqueda.trim().toLowerCase()
    if (buscado) lista = lista.filter((p) => p.nombre.toLowerCase().includes(buscado))

    return lista
  }, [productos, filtro, filtroCategoria, busqueda])

  useEffect(() => {
    setPagina(0)
  }, [filtro, filtroCategoria, busqueda])

  const totalFilas = productosFiltrados.length
  const haySiguiente = (pagina + 1) * FILAS_POR_PAGINA < totalFilas
  const productosPagina = productosFiltrados.slice(
    pagina * FILAS_POR_PAGINA,
    pagina * FILAS_POR_PAGINA + FILAS_POR_PAGINA,
  )

  function resetForm() {
    setEditandoId(null)
    setNombre('')
    setStockInicial('')
    setStockMinimo('')
    setCategoria('')
    setUnidades([filaVacia()])
    setUnidadesEliminadas([])
    setImagenUrlActual(null)
    setImagenArchivo(null)
    setImagenPreview(null)
    setImagenError(null)
    setQuitarImagen(false)
    setMensaje(null)
  }

  function elegirImagen(e) {
    const file = e.target.files?.[0]
    e.target.value = '' // permite re-elegir el mismo archivo después de un error
    if (!file) return

    const error = validarImagen(file)
    if (error) {
      setImagenError(error)
      return
    }

    setImagenError(null)
    setImagenArchivo(file)
    setQuitarImagen(false)
    setImagenPreview(URL.createObjectURL(file))
  }

  function quitarImagenSeleccionada() {
    setImagenArchivo(null)
    setImagenPreview(null)
    setImagenError(null)
    setQuitarImagen(true)
  }

  function abrirNuevo() {
    resetForm()
    setMostrarForm(true)
  }

  function editarProducto(producto) {
    setEditandoId(producto.id)
    setNombre(producto.nombre)
    setStockInicial(String(producto.stock_actual_unidad_base ?? ''))
    setStockMinimo(String(producto.stock_minimo ?? ''))
    setCategoria(producto.categoria ?? '')
    setUnidades(
      (producto.unidades_venta_producto ?? []).map((u) => ({
        id: u.id,
        nombre_unidad: u.nombre_unidad,
        factor_conversion_base: u.factor_conversion_base,
        costo_vigente: u.costo_vigente,
        precio_venta: u.precio_venta,
        precio_promocional: u.precio_promocional ?? '',
        precio_anterior: u.precio_anterior ?? '',
        cantidad_promocion: u.cantidad_promocion ?? '',
        precio_promocion_volumen: u.precio_promocion_volumen ?? '',
      })),
    )
    setUnidadesEliminadas([])
    setImagenUrlActual(producto.imagen_url ?? null)
    setImagenArchivo(null)
    setImagenPreview(null)
    setImagenError(null)
    setQuitarImagen(false)
    setMensaje(null)
    setMostrarForm(true)
  }

  function agregarFilaUnidad() {
    setUnidades((prev) => [...prev, filaVacia()])
  }

  function actualizarFilaUnidad(index, campo, valor) {
    setUnidades((prev) =>
      prev.map((u, i) => (i === index ? { ...u, [campo]: valor } : u)),
    )
  }

  function quitarFilaUnidad(index) {
    setUnidades((prev) => {
      const fila = prev[index]
      if (fila.id) setUnidadesEliminadas((elim) => [...elim, fila.id])
      return prev.filter((_, i) => i !== index)
    })
  }

  async function guardarProducto() {
    setMensaje(null)

    if (!nombre.trim()) {
      setMensaje({ tipo: 'error', texto: 'Falta el nombre del producto.' })
      return
    }

    const unidadesValidas = unidades.filter((u) => u.nombre_unidad.trim() && u.precio_venta !== '')

    if (unidadesValidas.length === 0) {
      setMensaje({ tipo: 'error', texto: 'Agregá al menos una unidad de venta con nombre y precio.' })
      return
    }

    const promoInvalida = unidadesValidas.find((u) => {
      const promo = precioOpcionalParaGuardar(u.precio_promocional)
      return promo !== null && promo >= Number(u.precio_venta)
    })

    if (promoInvalida) {
      setMensaje({
        tipo: 'error',
        texto: `El precio promocional de "${promoInvalida.nombre_unidad}" tiene que ser menor que su precio normal.`,
      })
      return
    }

    const anteriorInvalido = unidadesValidas.find((u) => {
      const anterior = precioOpcionalParaGuardar(u.precio_anterior)
      return anterior !== null && anterior <= Number(u.precio_venta)
    })

    if (anteriorInvalido) {
      setMensaje({
        tipo: 'error',
        texto: `El precio anterior de "${anteriorInvalido.nombre_unidad}" tiene que ser mayor que su precio actual.`,
      })
      return
    }

    // Se cobra la promo, así que el precio anterior nunca se mostraría.
    const ofertaDoble = unidadesValidas.find(
      (u) =>
        precioOpcionalParaGuardar(u.precio_promocional) !== null &&
        precioOpcionalParaGuardar(u.precio_anterior) !== null,
    )

    if (ofertaDoble) {
      setMensaje({
        tipo: 'error',
        texto: `"${ofertaDoble.nombre_unidad}" tiene precio promocional y precio anterior: dejá solo uno de los dos.`,
      })
      return
    }

    const volumenIncompleto = unidadesValidas.find(
      (u) =>
        (cantidadPromocionParaGuardar(u.cantidad_promocion) === null) !==
        (precioOpcionalParaGuardar(u.precio_promocion_volumen) === null),
    )

    if (volumenIncompleto) {
      setMensaje({
        tipo: 'error',
        texto: `La promo por cantidad de "${volumenIncompleto.nombre_unidad}" necesita cantidad y precio.`,
      })
      return
    }

    // Comparado con lo que se cobra hoy por unidad, igual que crear_pedido_online.
    const volumenSinAhorro = unidadesValidas.find((u) => {
      const cantidad = cantidadPromocionParaGuardar(u.cantidad_promocion)
      const precioBase = precioOpcionalParaGuardar(u.precio_promocional) ?? Number(u.precio_venta)
      return cantidad !== null && precioOpcionalParaGuardar(u.precio_promocion_volumen) >= cantidad * precioBase
    })

    if (volumenSinAhorro) {
      setMensaje({
        tipo: 'error',
        texto: `La promo por cantidad de "${volumenSinAhorro.nombre_unidad}" tiene que salir menos que comprar esa cantidad suelta.`,
      })
      return
    }

    setGuardando(true)

    if (editandoId) {
      // La imagen se resuelve ANTES del update de los campos del
      // producto para poder guardar todo en una sola llamada -- pero si
      // la subida falla, nunca se pierde el resto: sigue con la url que
      // ya había (o null si no tenía) y solo avisa en el mensaje final.
      let imagenUrlParaGuardar = imagenUrlActual
      let imagenUrlABorrar = null
      let avisoImagen = null

      if (quitarImagen) {
        imagenUrlABorrar = imagenUrlActual
        imagenUrlParaGuardar = null
      } else if (imagenArchivo) {
        try {
          imagenUrlParaGuardar = await subirImagen(editandoId, imagenArchivo)
          imagenUrlABorrar = imagenUrlActual
        } catch (e) {
          avisoImagen = `No se pudo subir la imagen nueva (${e.message}). El resto de los cambios se guardó igual.`
        }
      }

      const { error: errorProducto } = await supabase
        .from('productos')
        .update({
          nombre: nombre.trim(),
          stock_actual_unidad_base: Number(stockInicial) || 0,
          stock_minimo: Number(stockMinimo) || 0,
          categoria: categoria || null,
          imagen_url: imagenUrlParaGuardar,
        })
        .eq('id', editandoId)

      if (errorProducto) {
        setGuardando(false)
        setMensaje({ tipo: 'error', texto: errorProducto.message })
        return
      }

      if (imagenUrlABorrar) await borrarImagenAnterior(imagenUrlABorrar)

      const nuevas = unidadesValidas.filter((u) => !u.id)
      const existentes = unidadesValidas.filter((u) => u.id)

      const operaciones = []

      if (nuevas.length > 0) {
        operaciones.push(
          supabase
            .from('unidades_venta_producto')
            .insert(
              nuevas.map(({ id, ...u }) => ({
                ...u,
                precio_promocional: precioOpcionalParaGuardar(u.precio_promocional),
                precio_anterior: precioOpcionalParaGuardar(u.precio_anterior),
                cantidad_promocion: cantidadPromocionParaGuardar(u.cantidad_promocion),
                precio_promocion_volumen: precioOpcionalParaGuardar(u.precio_promocion_volumen),
                producto_id: editandoId,
              })),
            ),
        )
      }

      for (const u of existentes) {
        operaciones.push(
          supabase
            .from('unidades_venta_producto')
            .update({
              nombre_unidad: u.nombre_unidad,
              factor_conversion_base: Number(u.factor_conversion_base),
              costo_vigente: Number(u.costo_vigente),
              precio_venta: Number(u.precio_venta),
              precio_promocional: precioOpcionalParaGuardar(u.precio_promocional),
              precio_anterior: precioOpcionalParaGuardar(u.precio_anterior),
              cantidad_promocion: cantidadPromocionParaGuardar(u.cantidad_promocion),
              precio_promocion_volumen: precioOpcionalParaGuardar(u.precio_promocion_volumen),
            })
            .eq('id', u.id),
        )
      }

      if (unidadesEliminadas.length > 0) {
        operaciones.push(
          supabase.from('unidades_venta_producto').delete().in('id', unidadesEliminadas),
        )
      }

      const resultados = await Promise.all(operaciones)
      const conError = resultados.find((r) => r.error)

      setGuardando(false)

      if (conError) {
        setMensaje({ tipo: 'error', texto: conError.error.message })
        return
      }

      setMensaje({
        tipo: avisoImagen ? 'error' : 'exito',
        texto: avisoImagen ? `Producto actualizado. ${avisoImagen}` : 'Producto actualizado.',
      })
      resetForm()
      setMostrarForm(false)
      fetchProductos()
      return
    }

    const { data: producto, error: errorProducto } = await supabase
      .from('productos')
      .insert({
        nombre: nombre.trim(),
        sucursal_id: SUCURSAL_ID,
        stock_actual_unidad_base: Number(stockInicial) || 0,
        stock_minimo: Number(stockMinimo) || 0,
        categoria: categoria || null,
      })
      .select()
      .single()

    if (errorProducto) {
      setGuardando(false)
      setMensaje({ tipo: 'error', texto: errorProducto.message })
      return
    }

    const { error: errorUnidades } = await supabase.from('unidades_venta_producto').insert(
      unidadesValidas.map(({ id, ...u }) => ({
        ...u,
        factor_conversion_base: Number(u.factor_conversion_base),
        costo_vigente: Number(u.costo_vigente),
        precio_venta: Number(u.precio_venta),
        precio_promocional: precioOpcionalParaGuardar(u.precio_promocional),
        precio_anterior: precioOpcionalParaGuardar(u.precio_anterior),
        cantidad_promocion: cantidadPromocionParaGuardar(u.cantidad_promocion),
        precio_promocion_volumen: precioOpcionalParaGuardar(u.precio_promocion_volumen),
        producto_id: producto.id,
      })),
    )

    if (errorUnidades) {
      setGuardando(false)
      setMensaje({
        tipo: 'error',
        texto: `El producto se creó, pero falló al cargar las unidades: ${errorUnidades.message}`,
      })
      return
    }

    // La imagen se sube DESPUÉS de crear el producto (el nombre del
    // archivo necesita su id) -- si falla, el producto ya quedó creado
    // igual, solo se avisa que la foto no se pudo cargar.
    let avisoImagen = null
    if (imagenArchivo) {
      try {
        const url = await subirImagen(producto.id, imagenArchivo)
        const { error: errorImagen } = await supabase
          .from('productos')
          .update({ imagen_url: url })
          .eq('id', producto.id)
        if (errorImagen) avisoImagen = `No se pudo guardar la imagen (${errorImagen.message}).`
      } catch (e) {
        avisoImagen = `No se pudo subir la imagen (${e.message}).`
      }
    }

    setGuardando(false)

    const textoBase = `Producto "${producto.nombre}" creado — ya está visible en la tienda online.`
    setMensaje({
      tipo: avisoImagen ? 'error' : 'exito',
      texto: avisoImagen ? `${textoBase} ${avisoImagen}` : textoBase,
    })
    resetForm()
    setMostrarForm(false)
    fetchProductos()
  }

  return (
    <div>
      <h1>Productos</h1>

      <div className="staff-card">
        <button
          type="button"
          className="staff-btn"
          onClick={() => {
            if (mostrarForm) {
              resetForm()
              setMostrarForm(false)
            } else {
              abrirNuevo()
            }
          }}
        >
          {mostrarForm ? 'Cancelar' : '+ Nuevo producto'}
        </button>

        {esDueno && !mostrarForm && (
          <button
            type="button"
            className="staff-btn staff-btn-secundario"
            style={{ marginLeft: '0.5rem' }}
            onClick={() => {
              setMensajeMasivo(null)
              setMostrarMasivo(true)
            }}
          >
            Actualización masiva de precios
          </button>
        )}

        {mensajeMasivo && (
          <p className="staff-mensaje-exito" style={{ margin: '0.75rem 0 0' }}>
            {mensajeMasivo}
          </p>
        )}

        {mostrarForm && (
          <div style={{ marginTop: '1rem' }}>
            {editandoId && <p className="staff-badge staff-badge-pendiente">Editando producto existente</p>}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', marginBottom: '0.75rem', maxWidth: 360 }}>
              <label>
                <div style={{ fontWeight: 600, marginBottom: '0.2rem' }}>Nombre del producto</div>
                <input
                  type="text"
                  placeholder="Ej: Carne picada"
                  value={nombre}
                  onChange={(e) => setNombre(e.target.value)}
                  style={{ width: '100%' }}
                />
              </label>
              <label>
                <div style={{ fontWeight: 600, marginBottom: '0.2rem' }}>Stock</div>
                <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: '0.2rem' }}>
                  Acá va la cantidad de stock que tenés ahora mismo (cuánto hay hoy, no un mínimo ni una meta).
                </div>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  placeholder="Cantidad de stock"
                  value={stockInicial}
                  onChange={(e) => setStockInicial(e.target.value)}
                  style={{ width: 160 }}
                />
              </label>
              <label>
                <div style={{ fontWeight: 600, marginBottom: '0.2rem' }}>Stock mínimo</div>
                <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: '0.2rem' }}>
                  A partir de qué cantidad se considera "poco" este producto. Cuando el stock
                  actual quede por debajo de este número, el producto se va a marcar en rojo acá
                  y se va a bloquear la compra en la tienda online (el cajero puede seguir
                  vendiéndolo sin problema).
                </div>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  placeholder="Ej: 5"
                  value={stockMinimo}
                  onChange={(e) => setStockMinimo(e.target.value)}
                  style={{ width: 160 }}
                />
              </label>
              <label>
                <div style={{ fontWeight: 600, marginBottom: '0.2rem' }}>Categoría</div>
                <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: '0.2rem' }}>
                  En qué bloque de la tienda online aparece este producto. "Sin categoría" lo deja
                  afuera de los tres bloques (Carnicería/Verdulería/Más productos), pero sigue
                  visible en el catálogo completo de abajo.
                </div>
                <select value={categoria} onChange={(e) => setCategoria(e.target.value)} style={{ width: 200 }}>
                  {CATEGORIAS.map((c) => (
                    <option key={c.valor} value={c.valor}>
                      {c.etiqueta}
                    </option>
                  ))}
                </select>
              </label>

              <div>
                <div style={{ fontWeight: 600, marginBottom: '0.2rem' }}>Foto del producto</div>
                {(() => {
                  const imagenAMostrar = imagenPreview ?? (quitarImagen ? null : imagenUrlActual)
                  return (
                    <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'flex-start' }}>
                      <div className="staff-imagen-preview">
                        {imagenAMostrar ? (
                          <img src={imagenAMostrar} alt="" />
                        ) : (
                          <span className="staff-imagen-preview-vacia">Sin foto</span>
                        )}
                      </div>
                      <div>
                        {esDueno ? (
                          <>
                            <input type="file" accept="image/*" onChange={elegirImagen} />
                            <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginTop: '0.3rem' }}>
                              JPG, PNG o WEBP. Máximo 10 MB.
                            </div>
                            {imagenError && <p className="staff-mensaje-error" style={{ marginTop: '0.3rem' }}>{imagenError}</p>}
                            {imagenAMostrar && (
                              <button
                                type="button"
                                className="staff-btn staff-btn-secundario"
                                onClick={quitarImagenSeleccionada}
                                style={{ marginTop: '0.4rem' }}
                              >
                                Quitar imagen
                              </button>
                            )}
                          </>
                        ) : (
                          <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
                            Solo el dueño puede cambiar la foto.
                          </p>
                        )}
                      </div>
                    </div>
                  )
                })()}
              </div>
            </div>

            <h2>Unidades de venta</h2>
            <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
              El costo no se carga acá — arranca en 0 y se actualiza solo cuando confirmás una
              compra a proveedor (pantalla Compras).
            </p>
            <table className="staff-table">
              <thead>
                <tr>
                  <th>Unidad</th>
                  <th>Factor</th>
                  <th>Precio</th>
                  <th>Precio Promocional (Opcional)</th>
                  <th>Precio Anterior (Opcional)</th>
                  <th>Promo: Cantidad (Opcional)</th>
                  <th>Promo: Precio Total (Opcional)</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {unidades.map((u, i) => (
                  <tr key={i}>
                    <td>
                      <select
                        value={u.nombre_unidad}
                        onChange={(e) => actualizarFilaUnidad(i, 'nombre_unidad', e.target.value)}
                      >
                        <option value="">Unidad...</option>
                        {UNIDADES_COMUNES.map((nombreUnidad) => (
                          <option key={nombreUnidad} value={nombreUnidad}>
                            {nombreUnidad}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <input
                        type="number"
                        min="0"
                        step="0.0001"
                        value={u.factor_conversion_base}
                        onChange={(e) => actualizarFilaUnidad(i, 'factor_conversion_base', e.target.value)}
                        style={{ width: 80 }}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={u.precio_venta}
                        onChange={(e) => actualizarFilaUnidad(i, 'precio_venta', e.target.value)}
                        style={{ width: 90 }}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        min="0"
                        step="1"
                        placeholder="Sin promo"
                        value={u.precio_promocional}
                        onChange={(e) => actualizarFilaUnidad(i, 'precio_promocional', e.target.value)}
                        style={{ width: 110 }}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        min="0"
                        step="1"
                        placeholder="Sin oferta"
                        value={u.precio_anterior}
                        onChange={(e) => actualizarFilaUnidad(i, 'precio_anterior', e.target.value)}
                        style={{ width: 110 }}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        min="0"
                        step="0.1"
                        placeholder="Ej: 2"
                        value={u.cantidad_promocion}
                        onChange={(e) => actualizarFilaUnidad(i, 'cantidad_promocion', e.target.value)}
                        style={{ width: 90 }}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        min="0"
                        step="1"
                        placeholder="Sin promo"
                        value={u.precio_promocion_volumen}
                        onChange={(e) => actualizarFilaUnidad(i, 'precio_promocion_volumen', e.target.value)}
                        style={{ width: 110 }}
                      />
                    </td>
                    <td>
                      <button
                        type="button"
                        className="staff-btn staff-btn-secundario"
                        onClick={() => quitarFilaUnidad(i)}
                      >
                        Quitar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <button type="button" className="staff-btn staff-btn-secundario" onClick={agregarFilaUnidad} style={{ marginTop: '0.5rem' }}>
              + Otra unidad
            </button>

            <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginTop: '0.5rem' }}>
              El "factor" indica cuánto stock consume 1 unidad vendida (ej: si el stock se mide
              en kilos y la unidad es "Kilo", el factor es 1).
            </p>
            <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginTop: '0.5rem' }}>
              Precio promocional: si dejás este campo vacío, el producto se vende a su precio
              normal. Si le ponés un precio, aparecerá automáticamente en la sección Promociones.
            </p>
            <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginTop: '0.5rem' }}>
              Precio anterior: para una oferta directa, cargá el precio de antes en este campo y el
              rebajado en "Precio". Se cobra el de "Precio" y el anterior se muestra tachado en la
              tienda. Para terminar la oferta, volvé a subir "Precio" y vaciá este campo.
            </p>
            <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginTop: '0.5rem' }}>
              Promo por cantidad: con cantidad 2 y precio total $3999, cada 2 se cobran $3999 y lo que
              sobra va al precio normal. Se aplica solo en la tienda online, no en la caja.
            </p>

            {mensaje && (
              <p className={mensaje.tipo === 'error' ? 'staff-mensaje-error' : 'staff-mensaje-exito'} style={{ marginTop: '0.75rem' }}>
                {mensaje.texto}
              </p>
            )}

            <button type="button" className="staff-btn" onClick={guardarProducto} disabled={guardando} style={{ marginTop: '0.75rem' }}>
              {guardando ? 'Guardando...' : editandoId ? 'Guardar cambios' : 'Guardar producto'}
            </button>
          </div>
        )}
      </div>

      {loading && <p>Cargando productos...</p>}

      {error && (
        <div className="staff-card">
          <h2>Error al consultar Supabase</h2>
          <pre>{JSON.stringify(error, null, 2)}</pre>
        </div>
      )}

      {!loading && !error && (
        <div className="staff-card">
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.75rem', alignItems: 'center' }}>
            {FILTROS.map((f) => (
              <button
                key={f.valor}
                type="button"
                className={`staff-btn${filtro === f.valor ? '' : ' staff-btn-secundario'}`}
                onClick={() => setFiltro(f.valor)}
              >
                {f.etiqueta}
              </button>
            ))}
            <select
              value={filtroCategoria}
              onChange={(e) => setFiltroCategoria(e.target.value)}
              aria-label="Filtrar por categoría"
              style={{ marginLeft: 'auto' }}
            >
              <option value="Todas">Todas las categorías</option>
              {categoriasEnUso.map((valor) => (
                <option key={valor} value={valor}>
                  {CATEGORIAS.find((c) => c.valor === valor)?.etiqueta ?? valor}
                </option>
              ))}
            </select>
            <input
              type="text"
              placeholder="Buscar por nombre..."
              value={busqueda}
              onChange={(e) => setBusqueda(e.target.value)}
            />
          </div>

          {totalFilas === 0 && <p>No hay productos para este filtro.</p>}
          {totalFilas > 0 && (
            <>
            <p style={{ color: 'var(--color-text-muted)', fontSize: '0.85rem' }}>
              Mostrando {pagina * FILAS_POR_PAGINA + 1}–{Math.min((pagina + 1) * FILAS_POR_PAGINA, totalFilas)} de {totalFilas} productos
            </p>
            <table className="staff-table">
              <thead>
                <tr>
                  <th>Producto</th>
                  <th>Stock</th>
                  <th>Unidades de venta</th>
                  <th>Estado</th>
                  <th>Acciones</th>
                </tr>
              </thead>
              <tbody>
                {productosPagina.map((producto) => {
                  const bajo = esStockBajo(producto)
                  return (
                  <tr
                    key={producto.id}
                    className={bajo ? 'staff-fila-alerta' : undefined}
                    style={{ opacity: producto.activo === false ? 0.55 : 1 }}
                  >
                    <td>{producto.nombre}</td>
                    <td>{producto.stock_actual_unidad_base}</td>
                    <td>
                      {producto.unidades_venta_producto?.map((unidad) => (
                        <div key={unidad.id}>
                          {unidad.nombre_unidad} — ${unidad.precio_venta}
                          {unidad.precio_promocional != null && ` (promo $${unidad.precio_promocional})`}
                          {unidad.precio_anterior != null && ` (antes $${unidad.precio_anterior})`}
                          {unidad.cantidad_promocion != null &&
                            ` (${unidad.cantidad_promocion} x $${unidad.precio_promocion_volumen})`}
                        </div>
                      ))}
                    </td>
                    <td>
                      <span className={`staff-badge ${producto.activo === false ? 'staff-badge-cancelado' : 'staff-badge-pagado'}`}>
                        {producto.activo === false ? 'Eliminado' : 'Activo'}
                      </span>
                    </td>
                    <td style={{ display: 'flex', gap: '0.4rem' }}>
                      <button
                        type="button"
                        className="staff-btn staff-btn-secundario"
                        onClick={() => editarProducto(producto)}
                      >
                        Editar
                      </button>
                      <button
                        type="button"
                        className="staff-btn staff-btn-secundario"
                        onClick={() => cambiarActivo(producto)}
                      >
                        {producto.activo === false ? 'Reactivar' : 'Eliminar'}
                      </button>
                    </td>
                  </tr>
                  )
                })}
              </tbody>
            </table>

            <div style={{ display: 'flex', gap: '1rem', alignItems: 'center', marginTop: '0.75rem' }}>
              <button
                type="button"
                className="staff-btn staff-btn-secundario"
                onClick={() => setPagina((p) => p - 1)}
                disabled={pagina === 0}
              >
                ← Anterior
              </button>
              <span>Página {pagina + 1}</span>
              <button
                type="button"
                className="staff-btn staff-btn-secundario"
                onClick={() => setPagina((p) => p + 1)}
                disabled={!haySiguiente}
              >
                Siguiente →
              </button>
            </div>
            </>
          )}
        </div>
      )}

      <ActualizarPreciosMasivo
        abierto={mostrarMasivo}
        productos={productos}
        onCerrar={() => setMostrarMasivo(false)}
        onActualizado={(cantidad) => {
          setMostrarMasivo(false)
          setMensajeMasivo(
            cantidad === 1 ? 'Se actualizó 1 precio.' : `Se actualizaron ${cantidad} precios.`,
          )
          fetchProductos()
        }}
      />
    </div>
  )
}
