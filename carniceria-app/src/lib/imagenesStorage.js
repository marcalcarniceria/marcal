import { supabase } from '../supabaseClient'

const MAX_BYTES = 10 * 1024 * 1024
const TIPOS_VALIDOS = ['image/jpeg', 'image/png', 'image/webp']
const LADO_MAXIMO = 1000
const CALIDAD_WEBP = 0.8
const CALIDAD_WEBP_REINTENTO = 0.6
const CALIDAD_JPEG = 0.85
const CALIDAD_JPEG_REINTENTO = 0.65
const PESO_OBJETIVO = 400 * 1024

// Valida ANTES de intentar subir nada -- el input ya filtra con accept,
// pero accept es solo una sugerencia del selector de archivos, no una
// garantía (el usuario puede forzar otro tipo), así que se revisa igual acá.
// El límite es sobre el archivo ORIGINAL elegido, no sobre lo que se termina
// subiendo (eso se comprime antes de subir, ver comprimirImagen).
export function validarImagen(file) {
  if (!TIPOS_VALIDOS.includes(file.type)) {
    return 'Formato no permitido. Usá una imagen JPG, PNG o WEBP.'
  }
  if (file.size > MAX_BYTES) {
    return 'La imagen es muy pesada, probá con una más chica (máximo 10 MB).'
  }
  return null
}

function extensionDeArchivo(file) {
  const porTipo = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }
  return porTipo[file.type] ?? file.name.split('.').pop().toLowerCase()
}

// El bucket "productos" es público, así que la URL es siempre previsible
// a partir del path -- se guarda la URL completa (así el frontend de la
// tienda no necesita saber nada de Storage), pero acá hace falta poder ir
// de URL a path de nuevo para borrar el archivo viejo al reemplazar o
// quitar una imagen. Compartido entre productos y combos: ambos usan el
// mismo bucket, solo cambia el prefijo del nombre de archivo.
function pathDesdeUrlImagen(url) {
  const marca = '/object/public/productos/'
  const i = url.indexOf(marca)
  return i === -1 ? null : url.slice(i + marca.length)
}

// Dibuja el bitmap (ya orientado según el EXIF) en un canvas nuevo,
// redimensionado para que el lado más largo no supere LADO_MAXIMO -- nunca
// agranda una imagen más chica que eso. fondoBlanco es para el fallback a
// JPEG: ese formato no tiene canal alfa, así que sin esto lo transparente
// del original quedaría negro.
function dibujarEnCanvas(bitmap, fondoBlanco) {
  const escala = Math.min(1, LADO_MAXIMO / Math.max(bitmap.width, bitmap.height))
  const ancho = Math.round(bitmap.width * escala)
  const alto = Math.round(bitmap.height * escala)
  const canvas = document.createElement('canvas')
  canvas.width = ancho
  canvas.height = alto
  const ctx = canvas.getContext('2d')
  if (fondoBlanco) {
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, ancho, alto)
  }
  ctx.drawImage(bitmap, 0, 0, ancho, alto)
  return canvas
}

function aBlob(canvas, tipo, calidad) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('toBlob devolvió null'))), tipo, calidad)
  })
}

// Comprime en el navegador antes de subir: respeta la orientación EXIF de
// las fotos de celular (createImageBitmap con imageOrientation: 'from-image'),
// baja al lado máximo definido arriba y convierte a WebP. Si el navegador no
// devuelve realmente WebP (algunos no lo soportan en toBlob), cae a JPEG con
// fondo blanco. Si el resultado sigue pesando más de lo esperado, reintenta
// una vez con menos calidad. Si cualquier paso falla, devuelve null -- el
// llamador sube el archivo original tal cual, sin romper el flujo.
async function comprimirImagen(file) {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })

    let blob = await aBlob(dibujarEnCanvas(bitmap, false), 'image/webp', CALIDAD_WEBP)
    let ext = 'webp'

    if (blob.type !== 'image/webp') {
      blob = await aBlob(dibujarEnCanvas(bitmap, true), 'image/jpeg', CALIDAD_JPEG)
      ext = 'jpg'
    }

    if (blob.size > PESO_OBJETIVO) {
      const calidadReintento = ext === 'webp' ? CALIDAD_WEBP_REINTENTO : CALIDAD_JPEG_REINTENTO
      blob = await aBlob(dibujarEnCanvas(bitmap, ext === 'jpg'), blob.type, calidadReintento)
    }

    bitmap.close()
    return { blob, ext }
  } catch {
    return null
  }
}

// `prefijo` distingue de qué entidad es la imagen dentro del mismo bucket
// (ej: id del producto o "combo-<id>") -- solo afecta el nombre de
// archivo, no los permisos (la policy de Storage es por bucket, no por
// prefijo).
export async function subirImagen(prefijo, file) {
  const comprimida = await comprimirImagen(file)
  const archivoASubir = comprimida?.blob ?? file
  const ext = comprimida?.ext ?? extensionDeArchivo(file)
  const path = `${prefijo}-${Date.now()}.${ext}`

  // cacheControl largo: el nombre lleva Date.now(), así que es único y
  // nunca hay que invalidar una caché vieja por este archivo.
  const { error } = await supabase.storage.from('productos').upload(path, archivoASubir, {
    cacheControl: '31536000',
    upsert: false,
  })
  if (error) throw error

  const { data } = supabase.storage.from('productos').getPublicUrl(path)
  return data.publicUrl
}

// Best-effort: si falla borrar el archivo viejo no es grave (queda un
// archivo huérfano en Storage, nada más) -- nunca debe cortar el
// guardado por esto.
export async function borrarImagenAnterior(urlVieja) {
  const path = pathDesdeUrlImagen(urlVieja)
  if (!path) return
  await supabase.storage.from('productos').remove([path]).catch(() => {})
}
