import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { olvidarSeguimiento } from '../services/seguimientoInvitado.mjs';
import { onAuthChange, refrescarVerificacionCorreo } from '../services/firebase/auth';
import { getDocument, setDocument } from '../services/firebase/firestore';
import { getAdminRoleByEmail } from '../services/adminRoles';
import { LEGACY_USERS_COLLECTION, PORTAL_USERS_COLLECTION } from '../constants/userCollections';
import { doc, getDoc, onSnapshot, waitForPendingWrites } from '../services/firebase/observed.js';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { db } from '../services/firebase/config';

// Claves de localStorage que guardan datos personales o de comportamiento del
// usuario (nombre/DNI/teléfono/dirección del checkout, historial de productos
// vistos, búsquedas recientes). Si no se borran al cerrar sesión, en un
// dispositivo compartido la SIGUIENTE persona que entra ve datos de la
// anterior: el formulario de checkout precargado, notificaciones tipo "sigue
// disponible" sobre productos que vio otra persona, o sus búsquedas.
const PERSONAL_DATA_KEYS = [
  'checkout_customer_info',
  'landing_checkout_customer_info',
  'product_views_history',
  'wala_busquedas_recientes',
];
// `notified_behavior_${productId}` es una clave por producto (marca cuándo se
// avisó "sigue disponible" de ESE producto) — no hay una lista fija de ids,
// así que se limpian todas las que empiecen con este prefijo.
const NOTIFIED_BEHAVIOR_PREFIX = 'notified_behavior_';

// ── Lectura del perfil sin fiarse de un documento a medias ─────────────────
// El carrito (CartContext), el token de notificaciones y el propio arranque
// escriben en portal_clientes_users/{uid} con merge. Mientras esa escritura
// está pendiente, getDoc puede contestar con solo esos campos ({ id, cart }),
// aunque diga que viene del servidor: sin monedas, DNI ni teléfono. Puesto en
// el contexto, la cabecera marcaba 0 monedas y la cuenta pedía documento y
// teléfono hasta recargar (pasaba al entrar a /cuenta/misiones con productos
// en el carrito). Por eso, si la respuesta lleva escrituras pendientes o viene
// de la caché y no trae nada de un perfil, se espera a que esas escrituras se
// confirmen y se lee una vez más. Si sigue a medias, se devuelve un error y
// quien llama conserva el perfil que tenía.
const PERFIL_A_MEDIAS = 'Perfil a medias (escritura local pendiente)';
const pareceUnPerfil = (datos) =>
  ['email', 'dni', 'phone', 'monedas', 'accessSystem'].some((campo) => datos?.[campo] != null && datos[campo] !== '');
const conTope = (promesa, ms) => Promise.race([
  promesa,
  new Promise((_, reject) => setTimeout(() => reject(new Error('Firestore timeout')), ms)),
]);
const esFiable = (snap) => {
  const { fromCache, hasPendingWrites } = snap.metadata;
  if (!fromCache && !hasPendingWrites) return true;
  return snap.exists() && pareceUnPerfil(snap.data());
};
const resultadoDe = (snap) => (snap.exists()
  ? { data: { id: snap.id, ...snap.data() }, error: null }
  : { data: null, error: 'Documento no encontrado' });

async function leerPerfil(uid) {
  if (!db) return getDocument(PORTAL_USERS_COLLECTION, uid);
  const ref = doc(db, PORTAL_USERS_COLLECTION, uid);
  try {
    const snap = await conTope(getDoc(ref), 12000);
    if (esFiable(snap)) return resultadoDe(snap);
    // Sin red, waitForPendingWrites no termina nunca: se espera poco.
    await conTope(waitForPendingWrites(db), 5000).catch(() => {});
    const otraVez = await conTope(getDoc(ref), 8000);
    if (esFiable(otraVez)) return resultadoDe(otraVez);
    return { data: null, error: PERFIL_A_MEDIAS };
  } catch (error) {
    console.warn(`[Firestore] leerPerfil ${PORTAL_USERS_COLLECTION}/${uid}:`, error?.message || error);
    return { data: null, error: error?.message || 'error' };
  }
}

// Cuánto se espera a que Firebase diga quién entra antes de seguir sin sesión.
// Generoso a propósito: en una red mala la comprobación del token tarda unos
// segundos y no queremos tratar como invitado a quien sí tiene su cuenta.
const TOPE_SESION_MS = 8000;

const AuthContext = createContext();

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth debe usarse dentro de AuthProvider');
  }
  return context;
};

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [userProfile, setUserProfile] = useState(null);
  const [adminPermissions, setAdminPermissions] = useState(null);
  const [isAdminClaim, setIsAdminClaim] = useState(false);
  const [loading, setLoading] = useState(true);
  // ¿Ha llegado ya la primera respuesta de Firebase sobre quién entra?
  const sesionResuelta = useRef(false);
  const [activeWeeklyChallenge, setActiveWeeklyChallenge] = useState(null);
  const queryClient = useQueryClient();
  const prevUidRef = useRef(undefined);

  // Al cerrar sesión (o cambiar de cuenta en el mismo navegador): limpia el
  // caché de React Query y los datos de checkout guardados en localStorage.
  // Sin esto, con refetchOnMount/WindowFocus/Reconnect apagados (App.jsx) y
  // staleTime de 1h, cualquier dato que React Query ya tenía en memoria (o
  // el nombre/DNI/teléfono/dirección que el checkout guarda para autocompletar
  // la próxima compra) se lo queda sirviendo tal cual a la SIGUIENTE persona
  // que entre en ese mismo navegador — en un equipo compartido, eso es ver
  // los datos personales de otro usuario. Mismo patrón de detección
  // (comparar uid anterior vs. actual) que ya usan CartContext/WishlistContext.
  useEffect(() => {
    const uid = user?.uid;
    const prevUid = prevUidRef.current;
    prevUidRef.current = uid;
    if (prevUid === undefined) return; // primer render: nada que limpiar
    const huboLogout = !!prevUid && !uid;
    const cambioDeCuenta = !!prevUid && !!uid && prevUid !== uid;
    if (huboLogout || cambioDeCuenta) {
      olvidarSeguimiento();
      queryClient.clear();
      try {
        PERSONAL_DATA_KEYS.forEach((k) => localStorage.removeItem(k));
        Object.keys(localStorage)
          .filter((k) => k.startsWith(NOTIFIED_BEHAVIOR_PREFIX))
          .forEach((k) => localStorage.removeItem(k));
      } catch (_) {
        // localStorage puede no estar disponible (modo privado, etc.) — no bloquea el logout.
      }
    }
  }, [user, queryClient]);

  useEffect(() => {
    if (!db) return;

    const unsub = onSnapshot(doc(db, 'globals', 'activeChallenge'), (snapshot) => {
      if (snapshot.exists()) {
        setActiveWeeklyChallenge(snapshot.data());
      } else {
        setActiveWeeklyChallenge(null);
      }
    });

    return () => unsub();
  }, []);

  // Lectura del perfil con un reintento si falla por algo que no sea "no existe".
  const esNoEncontrado = (error) => /no encontrado|not found|no existe/i.test(String(error || ''));
  const leerPerfilPortal = async (uid) => {
    const leer = () => leerPerfil(uid).catch((e) => ({ data: null, error: e?.message || 'error' }));
    const primero = await leer();
    // A medias ya se volvió a leer dentro de leerPerfil: no se repite la espera.
    if (primero.data || esNoEncontrado(primero.error) || primero.error === PERFIL_A_MEDIAS) return primero;
    return leer();
  };
  // Si el perfil no cargó, se vuelve a intentar por detrás (cada 5 s, hasta 6
  // veces) y, cuando llega, se coloca: las pantallas se corrigen solas.
  const reintentarPerfil = (uid, intento = 1) => {
    setTimeout(async () => {
      const { data } = await leerPerfil(uid).catch(() => ({ data: null }));
      if (data) {
        setUserProfile((actual) => (actual && actual._perfilNoCargado ? data : actual));
      } else if (intento < 6) {
        reintentarPerfil(uid, intento + 1);
      }
    }, 5000);
  };

  useEffect(() => {
    // Reloj de seguridad: Firebase puede no contestar NUNCA quién entra. Pasa
    // cuando el navegador tiene bloqueado (o colgado) IndexedDB, que es donde
    // viven la sesión guardada y la caché de Firestore: entonces ni el aviso de
    // sesión llega ni las lecturas terminan — se ven en consola como
    // "[Firestore] getDocument ...: Firestore timeout" una detrás de otra.
    //
    // Sin este tope, `loading` se quedaba en true para siempre y con él toda
    // pantalla que espere a saber quién entra. Al cumplirse el plazo se sigue
    // con lo que haya (normalmente, sin sesión); si la sesión aparece más tarde,
    // onAuthChange la coloca igual y la pantalla se actualiza sola.
    const rendirse = setTimeout(() => {
      if (sesionResuelta.current) return;
      console.warn(
        '[Auth] Firebase no ha dicho quién entra en ' + (TOPE_SESION_MS / 1000) + ' s. ' +
        'Se sigue sin sesión. Suele ser IndexedDB bloqueado o ocupado por otra pestaña.'
      );
      setLoading(false);
    }, TOPE_SESION_MS);

    const unsubscribe = onAuthChange(async (firebaseUser) => {
      // Se reactiva `loading` en CADA transición, no solo en el montaje inicial.
      // Sin esto: tras el montaje `loading` ya queda en `false`; si el usuario
      // inicia sesión DESPUÉS (ej. clic en "Iniciar con Google" con la app ya
      // cargada), `setUser(firebaseUser)` de abajo pone `user` al instante pero
      // `userProfile` sigue siendo el viejo (null) hasta que terminan las lecturas
      // de Firestore — con `loading` en `false` de por medio, cualquier pantalla
      // que espere `!loading` para decidir a dónde mandar (Login/Register/
      // CompleteProfilePage) actúa con ese perfil viejo y manda a "completar
      // perfil" aunque el perfil real ya esté completo; un instante después llega
      // el perfil de verdad y se autocorrige — se ve como un parpadeo molesto.
      setLoading(true);
      try {
        if (firebaseUser) {
          setUser(firebaseUser);

          // ── Arranque en PARALELO ────────────────────────────────────────
          // Todo lo de aquí abajo bloquea `loading`, y con `loading` en true no
          // se pinta la app. Antes iban uno detrás de otro con `await`: token,
          // luego el perfil, luego (si hacía falta) el doc legacy, luego el rol
          // admin. Son 3-4 idas y vueltas a la red ENCADENADAS — en datos
          // móviles, segundos enteros de pantalla de carga por nada, porque no
          // dependen unos de otros. Ahora salen todos a la vez y se espera una
          // sola vez, así que el coste es el de la petición más lenta, no la
          // suma de todas.
          const [tokenResult, perfilPortal, rolAdmin] = await Promise.all([
            // Rol admin desde custom claims de Firebase Auth (fuente de verdad).
            // Nunca desde localStorage ni emails hardcodeados (ver
            // FASE-0-SEGURIDAD.md, H-01/H-09).
            //
            // Sin forceRefresh: se lee el token que ya está en el dispositivo.
            // forceRefresh=true obligaba a un viaje al servidor de tokens de
            // Google EN CADA APERTURA de la app, solo para el caso raro de un
            // admin al que le acaban de revocar el permiso. Ese caso se sigue
            // cubriendo con el refresco de abajo, que corre por detrás sin
            // retener la pantalla; y las reglas de Firestore revalidan
            // server-side con el token real en cada petición de todos modos.
            firebaseUser.getIdTokenResult().catch(() => null),
            leerPerfilPortal(firebaseUser.uid),
            // Permisos admin desde adminRoles (RBAC por email). El bootstrap por
            // email hardcodeado fue eliminado (H-01); conceder admin se hace con
            // custom claims vía la Cloud Function setAdminClaim / el script
            // scripts/set-admin-claims.js.
            firebaseUser.email
              ? getAdminRoleByEmail(firebaseUser.email).catch(() => null)
              : Promise.resolve(null),
          ]);

          setIsAdminClaim(tokenResult?.claims?.admin === true);
          setAdminPermissions(rolAdmin ? rolAdmin.permissions || [] : []);

          // Revocar el claim admin a alguien debe notarse en la UI (AdminBar/
          // AdminRoute) sin esperar a que caduque el token cacheado (hasta ~1 h).
          // Se comprueba contra el servidor, pero POR DETRÁS: si el claim cambió,
          // la UI se corrige sola un instante después en vez de retener el
          // arranque de todo el mundo.
          firebaseUser
            .getIdTokenResult(true)
            .then((fresco) => setIsAdminClaim(fresco?.claims?.admin === true))
            .catch(() => { /* sin red: vale el token local */ });

          let profileData = perfilPortal?.data || null;
          // El perfil EXISTE pero no se pudo leer (red lenta, timeout, IndexedDB
          // bloqueado). Antes se usaba un perfil vacío de reemplazo: la app creía
          // que faltaban DNI y teléfono, mandaba a "Completar perfil" con todo en
          // blanco y, peor, generaba un código de referido nuevo que PISABA el
          // real. Ahora se marca como "no cargado", no se escribe nada y se
          // reintenta por detrás.
          const perfilNoCargado = !profileData && perfilPortal?.error && !esNoEncontrado(perfilPortal.error);

          if (perfilNoCargado) {
            profileData = { email: firebaseUser.email, role: 'client', _perfilNoCargado: true };
            reintentarPerfil(firebaseUser.uid);
          } else if (!profileData) {
            // Intentar obtener de legacy users si no existe en portal. Este sí
            // va después: solo tiene sentido preguntarlo cuando el portal no
            // tiene el documento, que es el caso minoritario.
            const { data: legacyDoc } = await getDocument(LEGACY_USERS_COLLECTION, firebaseUser.uid);
            profileData = legacyDoc || {
              email: firebaseUser.email,
              role: 'client',
            };
          }

          // Generar referralCode si no tiene (nunca sobre un perfil que no cargó).
          if (!profileData._perfilNoCargado && !profileData.referralCode) {
            const newCode = 'KS-' + Math.random().toString(36).substring(2, 8).toUpperCase();
            profileData.referralCode = newCode;

            // Guardar en Firestore asíncronamente
            setDocument(PORTAL_USERS_COLLECTION, firebaseUser.uid, { referralCode: newCode });
          }

          // Update lastAppOpen if not updated today
          const _d1 = new Date();
          const todayStr = `${_d1.getFullYear()}-${String(_d1.getMonth() + 1).padStart(2, '0')}-${String(_d1.getDate()).padStart(2, '0')}`;

          if (!profileData._perfilNoCargado && profileData.lastAppOpen !== todayStr) {
            profileData.lastAppOpen = todayStr;
            setDocument(PORTAL_USERS_COLLECTION, firebaseUser.uid, { lastAppOpen: todayStr });
          }

          setUserProfile(profileData);
        } else {
          setUser(null);
          setUserProfile(null);
          setAdminPermissions(null);
          setIsAdminClaim(false);
        }
      } finally {
        // En `finally` a propósito: entre medias hay lecturas de Firestore que
        // pueden reventar (getAdminRoleByEmail, por ejemplo, no lleva tope de
        // espera). Si una lanzaba, se salía de aquí sin apagar `loading` y la
        // app se quedaba cargando para siempre CON la sesión ya puesta.
        sesionResuelta.current = true;
        clearTimeout(rendirse);
        setLoading(false);
      }
    });

    return () => {
      clearTimeout(rendirse);
      unsubscribe();
    };
  }, []);

  const updateUserProfile = React.useCallback(async (updates) => {
    if (!user) return { error: 'Usuario no autenticado' };

    const { error } = await setDocument(PORTAL_USERS_COLLECTION, user.uid, updates);

    if (error && error.includes('Firebase no está configurado')) {
      // En modo desarrollo, actualizar solo localmente
      setUserProfile((prev) => ({ ...prev, ...updates }));
      return { error: null };
    }

    if (!error) {
      setUserProfile((prev) => ({ ...prev, ...updates }));
    }

    return { error };
  }, [user]);

  const linkDNI = React.useCallback(async (dni, phone) => {
    return await updateUserProfile({ dni, phone });
  }, [updateUserProfile]);

  const calculateActiveCoins = React.useCallback(() => {
    // Las monedas son permanentes ahora
    return userProfile?.monedas || 0;
  }, [userProfile]);

  // ── Economía SERVER-AUTHORITATIVE (Fase 0, H-06) ────────────────────
  // El cliente nunca escribe campos de saldo; invoca Cloud Functions callable.
  const callFn = React.useCallback(async (name, payload = {}) => {
    try {
      const res = await httpsCallable(getFunctions(), name)(payload);
      return { error: null, data: res.data };
    } catch (e) {
      return {
        error: e?.message || e?.code || 'Error en el servidor',
        code: e?.code,
        details: e?.details,
      };
    }
  }, []);

  // Recarga el perfil tras una mutación server-side (saldos, rachas, etc.).
  const reloadProfile = React.useCallback(async () => {
    if (!user) return null;

    // Si no llega un perfil fiable se devuelve null y se conserva el que había.
    const { data, error } = await leerPerfil(user.uid);

    if (!error && data) {
      setUserProfile(data);
      return data;
    }

    return null;
  }, [user]);

  const claimMonedas = React.useCallback(async (pedidoId, amount = 10) => {
    const cleanPedidoId = String(pedidoId ?? '').trim();
    const cleanAmount = Number(amount) || 10;

    if (!user) {
      return { error: 'Usuario no autenticado' };
    }

    if (!userProfile) {
      return { error: 'No profile' };
    }

    if (!cleanPedidoId) {
      return { error: 'Pedido inválido' };
    }

    const reclamadas = Array.isArray(userProfile?.monedasReclamadas)
      ? userProfile.monedasReclamadas.map((id) => String(id ?? '').trim())
      : [];

    if (reclamadas.includes(cleanPedidoId)) {
      return { error: 'Ya reclamado' };
    }

    const res = await callFn('secureClaimMonedas', {
      pedidoId: cleanPedidoId,
      amount: cleanAmount,
    });

    if (res.error) {
      console.error('secureClaimMonedas error:', res);
      return res;
    }

    const freshProfile = await reloadProfile();

    // Si la Cloud Function sí respondió bien pero el perfil todavía no llegó
    // actualizado por latencia/cache, reflejamos el cambio localmente para que
    // el header suba al instante. La fuente real sigue siendo el servidor.
    if (!freshProfile) {
      setUserProfile((prev) => {
        if (!prev) return prev;

        const prevReclamadas = Array.isArray(prev.monedasReclamadas)
          ? prev.monedasReclamadas.map((id) => String(id ?? '').trim())
          : [];

        if (prevReclamadas.includes(cleanPedidoId)) return prev;

        return {
          ...prev,
          monedas: Number(prev.monedas || 0) + cleanAmount,
          monedasReclamadas: [...prevReclamadas, cleanPedidoId],
        };
      });
    } else {
      const freshReclamadas = Array.isArray(freshProfile.monedasReclamadas)
        ? freshProfile.monedasReclamadas.map((id) => String(id ?? '').trim())
        : [];

      if (!freshReclamadas.includes(cleanPedidoId)) {
        setUserProfile((prev) => {
          if (!prev) return freshProfile;

          const prevReclamadas = Array.isArray(prev.monedasReclamadas)
            ? prev.monedasReclamadas.map((id) => String(id ?? '').trim())
            : [];

          if (prevReclamadas.includes(cleanPedidoId)) return prev;

          return {
            ...freshProfile,
            monedas: Number(freshProfile.monedas || prev.monedas || 0) + cleanAmount,
            monedasReclamadas: [...prevReclamadas, cleanPedidoId],
          };
        });
      }
    }

    return res;
  }, [user, userProfile, callFn, reloadProfile]);

  const spendMonedas = React.useCallback(async (amount) => {
    const res = await callFn('spendCoinsSecure', { amount });
    if (!res.error) await reloadProfile();
    return res;
  }, [callFn, reloadProfile]);

  const freezeMonedas = React.useCallback(async (amount, orderId) => {
    const res = await callFn('freezeCoinsSecure', { amount, orderId });
    if (!res.error) await reloadProfile();
    return res;
  }, [callFn, reloadProfile]);

  const feedKapi = React.useCallback(async () => {
    const res = await callFn('feedKapiSecure');
    if (res.error) return res;
    // El servidor ya devuelve los campos que escribió en la transacción (saldo,
    // fecha, felicidad, racha). Antes se esperaba además a releer el perfil
    // entero: otra ida y vuelta a Firestore antes de ver la moneda.
    const d = res.data || {};
    if (d.lastKapiClaimDate && typeof d.monedas === 'number') {
      const campos = {
        monedas: d.monedas,
        lastKapiClaimDate: d.lastKapiClaimDate,
        kapiHappiness: d.kapiHappiness,
        weeklyClaimsData: d.weeklyClaimsData,
      };
      if (d.ruletaDisponibleDe) campos.ruletaDisponibleDe = d.ruletaDisponibleDe;
      setUserProfile((prev) => (prev ? { ...prev, ...campos } : prev));
    } else {
      await reloadProfile();
    }
    return res;
  }, [callFn, reloadProfile]);

  // La verificación puede ocurrir en otro navegador. Renovar el token antes
  // de pedir la asociación, también cuando se vuelve a esta pestaña.
  const uidSesion = user && !user.isAnonymous ? user.uid : null;
  const correoSesion = user?.email;
  const verificado = user?.emailVerified;
  useEffect(() => {
    if (!uidSesion || !correoSesion) return undefined;
    let activo = true;
    let ocupado = false;
    let terminado = false;
    const comprobar = async () => {
      if (!activo || ocupado || terminado || document.hidden) return;
      ocupado = true;
      try {
        if (!verificado && !(await refrescarVerificacionCorreo())) return;
        if (!activo) return;
        const { data } = await httpsCallable(getFunctions(), 'misPedidosSecure')({ vincularInvitados: true });
        if (activo && data.emailVerificado) {
          terminado = true;
          window.dispatchEvent(new Event('wala:correo-verificado'));
        }
      } catch { /* Mis pedidos también vincula al abrir la lista. */ }
      finally { ocupado = false; }
    };
    const t = setTimeout(comprobar, 1200);
    const intervalo = verificado ? undefined : setInterval(comprobar, 30000);
    const parar = setTimeout(() => clearInterval(intervalo), 10 * 60 * 1000);
    window.addEventListener('focus', comprobar);
    document.addEventListener('visibilitychange', comprobar);
    return () => {
      activo = false;
      clearTimeout(t); clearInterval(intervalo); clearTimeout(parar);
      window.removeEventListener('focus', comprobar);
      document.removeEventListener('visibilitychange', comprobar);
    };
  }, [uidSesion, correoSesion, verificado]);

  // Despierta la función de Walito (ver feedKapiSecure): sin esto, la primera
  // comida del día esperaba el arranque en frío del servidor.
  const calentarKapi = React.useCallback(() => {
    httpsCallable(getFunctions(), 'feedKapiSecure')({ ping: true }).catch(() => {});
  }, []);

  const processChallengeEvent = React.useCallback(async (actionType, count = 1) => {
    if (!activeWeeklyChallenge) return { error: null };

    const res = await callFn('recordChallengeEventSecure', { actionType, count });
    if (!res.error) await reloadProfile();

    return res;
  }, [callFn, reloadProfile, activeWeeklyChallenge]);

  // El monto lo decide el servidor (bono fijo por completar la encuesta).
  const grantSurveyReward = React.useCallback(async () => {
    const res = await callFn('grantSurveyRewardSecure', {});
    if (!res.error) await reloadProfile();
    return res;
  }, [callFn, reloadProfile]);

  // Paga las fechas importantes nuevas que el usuario ya guardó en su perfil.
  // El servidor las valida y decide cuánto; devuelve { data: { reward } }.
  const claimDatesReward = React.useCallback(async () => {
    const res = await callFn('claimDatesRewardSecure', {});
    if (!res.error && res.data?.reward > 0) await reloadProfile();
    return res;
  }, [callFn, reloadProfile]);

  const validateDatesStreak = React.useCallback(async (completedOrders) => {
    const covered = (completedOrders || [])
      .filter((o) => o.fechaEspecial || o.motivoRegalo)
      .map((o) => o.fechaEspecial || o.motivoRegalo);

    const uniqueDates = [...new Set(covered)].length;

    const res = await callFn('claimDatesStreakSecure', { uniqueDates });
    if (!res.error) await reloadProfile();

    return res;
  }, [callFn, reloadProfile]);

  // Perfil incompleto SOLO si faltan dni o phone (vacíos). NO se exige formato
  // peruano: un extranjero guarda su documento en `dni` y su teléfono internacional
  // en `phone`, así que con ambos no vacíos su perfil queda completo (no se bloquea).
  const profileIncomplete = !!user && !!userProfile && !userProfile._perfilNoCargado &&
    (!String(userProfile.dni || '').trim() || !String(userProfile.phone || '').trim());

  // Admin = custom claim (fuente de verdad) o permisos en adminRoles (RBAC).
  // Sin localStorage ni emails hardcodeados (eliminados en Fase 0, H-01/H-09).
  const effectiveAdminPermissions = (adminPermissions && adminPermissions.length > 0)
    ? adminPermissions
    : (isAdminClaim ? ['superadmin'] : []);

  const isAdmin = isAdminClaim || effectiveAdminPermissions.length > 0;

  const value = React.useMemo(() => ({
    user,
    userProfile,
    adminPermissions: effectiveAdminPermissions,
    loading,
    updateUserProfile,
    linkDNI,
    claimMonedas,
    spendMonedas,
    freezeMonedas,
    grantSurveyReward,
    claimDatesReward,
    feedKapi,
    calentarKapi,
    validateDatesStreak,
    processChallengeEvent,
    reloadProfile,
    activeWeeklyChallenge,
    activeMainCoins: calculateActiveCoins(),
    isAuthenticated: !!user,
    isAdmin,
    profileIncomplete,
  }), [
    user,
    userProfile,
    effectiveAdminPermissions,
    loading,
    updateUserProfile,
    linkDNI,
    claimMonedas,
    spendMonedas,
    freezeMonedas,
    grantSurveyReward,
    claimDatesReward,
    feedKapi,
    calentarKapi,
    validateDatesStreak,
    processChallengeEvent,
    reloadProfile,
    activeWeeklyChallenge,
    calculateActiveCoins,
    profileIncomplete,
    isAdmin,
  ]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
