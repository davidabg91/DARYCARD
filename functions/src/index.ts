import * as functions from "firebase-functions";
import * as admin from "firebase-admin";
import { buildGtfs, zipGtfs } from "./gtfs";
import { buildRealtime, encodeRealtime } from "./gtfsRt";
import { handleDisruption, type DisruptionRequest } from "./disruptions";
import { locateStops } from "./stopLocator";
import { suggestTimes } from "./stopTimes";
import { buildShapes } from "./lineShapes";
import { buildCardList, cardPhotos, trustedDevice } from "./cardList";
import { findDevice, pickOrigin, placeOf } from "./scanOrigin";
import { indexChanged, mirrorClient, rebuildClientIndex } from "./clientIndex";
import { dayOf, entryOf, syncScan } from "./scanDays";
import { isDeepStrictEqual } from "util";

admin.initializeApp();

/**
 * Keeps the public `nfc_uids/{UID} -> clientId` lookup in sync with each client's
 * `nfcUid` field. A terminal that could read only the chip's physical UID (not the
 * printed URL) uses this mapping to still resolve the card to its profile.
 * Runs only when `nfcUid` actually changes, so ordinary scan-counter writes are
 * ignored (no wasted writes, no loops — it writes to a different collection).
 */
export const syncNfcUid = functions.firestore
    .document("clients/{clientId}")
    .onWrite(async (change) => {
        const before = change.before.exists ? change.before.data() : undefined;
        const after = change.after.exists ? change.after.data() : undefined;
        const beforeUid = before?.nfcUid ? String(before.nfcUid).toUpperCase() : "";
        const afterUid = after?.nfcUid ? String(after.nfcUid).toUpperCase() : "";
        if (beforeUid === afterUid) return;

        const db = admin.firestore();
        const batch = db.batch();
        if (beforeUid) batch.delete(db.collection("nfc_uids").doc(beforeUid));
        if (afterUid) {
            batch.set(db.collection("nfc_uids").doc(afterUid), {
                clientId: change.after.id,
                updatedAt: new Date().toISOString(),
            });
        }
        await batch.commit();
    });


/**
 * Creates a new staff user (auth account + Firestore profile) on behalf of an
 * admin. Done in a Cloud Function with the Admin SDK so that:
 *   1. The calling admin is NOT signed out (the client SDK's
 *      createUserWithEmailAndPassword would switch the active session).
 *   2. Firestore rules can keep `users` writes admin-only — only this function,
 *      running with elevated privileges, can create the profile document.
 */
export const createStaffUser = functions.https.onCall(async (data, context) => {
    const callerUid = context.auth?.uid;
    if (!callerUid) {
        throw new functions.https.HttpsError(
            "unauthenticated", "Трябва да сте влезли в системата."
        );
    }

    const callerDoc = await admin.firestore().doc(`users/${callerUid}`).get();
    if (!callerDoc.exists || callerDoc.data()?.role !== "admin") {
        throw new functions.https.HttpsError(
            "permission-denied",
            "Само администратори могат да добавят персонал."
        );
    }

    const email = String(data?.email || "").trim();
    const password = String(data?.password || "");
    const role = ["admin", "moderator", "inspector"].includes(data?.role)
        ? data.role
        : "moderator";

    if (!email || password.length < 6) {
        throw new functions.https.HttpsError(
            "invalid-argument",
            "Невалиден имейл или парола (минимум 6 знака)."
        );
    }

    const userRecord = await admin.auth().createUser({ email, password });
    await admin.firestore().doc(`users/${userRecord.uid}`).set({
        username: email,
        role,
        createdAt: new Date().toISOString(),
    });

    return { uid: userRecord.uid };
});

// ===========================================================================
// Failed-login monitoring: the login page reports failed attempts here. We
// enrich with the caller's IP + geolocation, log every attempt, and push an
// alert to admin devices only when attempts repeat from the same IP (so a
// single mistyped password doesn't notify anyone). Callable WITHOUT auth,
// because the user is not signed in when a login fails.
// ===========================================================================
interface GeoInfo {
    city?: string;
    region?: string;
    country?: string;
    countryCode?: string;
    isp?: string;
    lat?: number;
    lon?: number;
    timezone?: string;
}

interface IpWhoResponse {
    success?: boolean;
    city?: string;
    region?: string;
    country?: string;
    country_code?: string;
    latitude?: number;
    longitude?: number;
    connection?: { isp?: string; org?: string };
    timezone?: { id?: string };
}

const ALERT_THRESHOLD = 3;
const WINDOW_MS = 10 * 60 * 1000; // 10 minutes

export const reportFailedLogin = functions.https.onCall(async (data, context) => {
    const req = context.rawRequest;
    const xff = (req.headers["x-forwarded-for"] as string) || "";
    const ip = (xff.split(",")[0] || req.ip || "unknown").trim();
    const email = String(data?.email || "").slice(0, 200);
    const errorCode = String(data?.errorCode || "unknown").slice(0, 100);
    const ua = String(data?.ua || req.headers["user-agent"] || "").slice(0, 500);

    // Best-effort geolocation from the IP (free, no key). Never blocks the flow.
    const geo: GeoInfo = {};
    try {
        const r = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`);
        if (r.ok) {
            const g = (await r.json()) as IpWhoResponse;
            if (g && g.success !== false) {
                geo.city = g.city;
                geo.region = g.region;
                geo.country = g.country;
                geo.countryCode = g.country_code;
                geo.isp = g.connection?.isp || g.connection?.org;
                geo.lat = g.latitude;
                geo.lon = g.longitude;
                geo.timezone = g.timezone?.id;
            }
        }
    } catch (err) {
        console.warn("Geo lookup failed:", err);
    }

    const now = Date.now();
    const db = admin.firestore();
    const ipKey = (ip.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 200)) || "unknown";
    const counterRef = db.collection("login_attempt_counters").doc(ipKey);

    let shouldAlert = false;
    let windowCount = 0;
    await db.runTransaction(async (tx) => {
        const snap = await tx.get(counterRef);
        const d = snap.exists ? snap.data() || {} : {};
        let count = (d.count as number) || 0;
        let windowStart = (d.windowStart as number) || 0;
        let lastAlertAt = (d.lastAlertAt as number) || 0;

        if (now - windowStart > WINDOW_MS) {
            count = 0;
            windowStart = now;
        }
        count += 1;
        windowCount = count;

        if (count >= ALERT_THRESHOLD && now - lastAlertAt > WINDOW_MS) {
            shouldAlert = true;
            lastAlertAt = now;
        }

        tx.set(counterRef, {
            count,
            windowStart,
            lastAlertAt,
            ip,
            lastEmail: email,
            updatedAt: new Date().toISOString(),
        }, { merge: true });
    });

    // Log the attempt (cap per window to avoid flooding the collection during a burst).
    if (windowCount <= 50) {
        await db.collection("login_attempts").add({
            timestamp: new Date().toISOString(),
            email,
            errorCode,
            ip,
            ua,
            attemptInWindow: windowCount,
            ...geo,
        });
    }

    if (shouldAlert) {
        const tokensSnap = await db.collection("admin_push_tokens").get();
        const tokens: string[] = [];
        tokensSnap.forEach((t) => {
            const tok = t.data().token;
            if (tok) tokens.push(tok);
        });

        if (tokens.length > 0) {
            const loc = [geo.city, geo.country].filter(Boolean).join(", ") || "неизвестно местоположение";
            const response = await admin.messaging().sendEachForMulticast({
                notification: {
                    title: "⚠️ Опит за неоторизиран вход",
                    body: `${windowCount} неуспешни опита от ${loc} (IP ${ip}). Имейл: ${email || "—"}`,
                },
                tokens,
            });

            // Remove tokens that are no longer valid.
            response.responses.forEach((res, i) => {
                if (!res.success) {
                    const code = res.error?.code;
                    if (code === "messaging/registration-token-not-registered" ||
                        code === "messaging/invalid-registration-token") {
                        tokensSnap.docs[i].ref.delete().catch(() => { /* ignore cleanup errors */ });
                    }
                }
            });
        }
    }

    return { ok: true, windowCount, alerted: shouldAlert };
});

/**
 * Triggers when a new push notification document is created in Firestore.
 * Fetches relevant tokens and sends messages via FCM.
 */
export const sendPushNotification = functions.firestore
    .document("push_notifications/{notificationId}")
    .onCreate(async (snapshot: admin.firestore.QueryDocumentSnapshot) => {
        const data = snapshot.data();
        if (!data) return;

        const { title, body, courseId } = data;

        try {
            // Find subscribers based on courseId
            let query: admin.firestore.Query;
            if (courseId === "all") {
                query = admin.firestore().collection("push_subscriptions");
            } else {
                query = admin.firestore()
                    .collection("push_subscriptions")
                    .where("courseId", "==", courseId);
            }

            const subscribers = await query.get();
            const tokens: string[] = [];

            subscribers.forEach((doc: admin.firestore.QueryDocumentSnapshot) => {
                const token = doc.data().token;
                if (token && !tokens.includes(token)) {
                    tokens.push(token);
                }
            });

            if (tokens.length === 0) {
                console.log("No subscribers found for sending.");
                return;
            }

            // Messages are sent via multicast in batches of 500
            const batchSize = 500;
            for (let i = 0; i < tokens.length; i += batchSize) {
                const batchTokens = tokens.slice(i, i + batchSize);
                const message = {
                    notification: {
                        title: title,
                        body: body,
                        image: 'https://darycommerce.com/pwa-icon.png' // Big image if supported
                    },
                    webpush: {
                        notification: {
                            title: title,
                            body: body,
                            icon: 'https://darycommerce.com/pwa-icon.png',
                            badge: 'https://darycommerce.com/favicon.png',
                            image: 'https://darycommerce.com/pwa-icon.png'
                        },
                        fcmOptions: {
                            link: 'https://darycommerce.com/'
                        }
                    },
                    android: {
                        notification: {
                            icon: 'stock_white_24dp',
                            color: '#ff5252',
                            image: 'https://darycommerce.com/pwa-icon.png'
                        }
                    },
                    tokens: batchTokens,
                };

                const response = await admin.messaging().sendEachForMulticast(message);
                console.log(`Successfully sent ${response.successCount} notifications in batch ${i / batchSize + 1}`);
                
                // Track failure count if any
                if (response.failureCount > 0) {
                    console.log(`Failed notifications in batch: ${response.failureCount}`);
                    // Optionally: scan for expired tokens (error === 'messaging/registration-token-not-registered') 
                    // and remove them fromFirestore.
                }
            }
        } catch (error) {
            console.error("Error broadcasting push notification:", error);
        }
    });

/**
 * Alerts subscribed admins the moment a card is scanned WITHOUT a valid
 * subscription for that month (or while canceled) — so they can go inspect
 * the bus. Triggered on every real (non-passback) scan; only invalid ones
 * fire an alert. Throttled per card to avoid flooding.
 *
 * Subscribers = admin_push_tokens docs with `unpaidAlerts == true`
 * (enabled via the UnpaidAlertsButton in the admin panel).
 */
const UNPAID_ALERT_THROTTLE_MS = 15 * 60 * 1000; // не по-често от веднъж на 15 мин за една карта
// Едно прочитане на картата може да остави два записа (оверлеят ТРАНЗИТ и профилът,
// понякога от различни браузъри). Записи на една карта в този прозорец се смятат за
// едно и също прочитане.
const TWIN_WINDOW_MS = 90 * 1000;
// Картата се чете и в офиса — при създаване на профил и при подновяване. Такова
// прочитане е около момента на регистрацията или на плащането, а не качване в
// автобус, затова не влиза в отчета. Измерено: 156 от 600 реда бяха в рамките на
// 5 минути от регистрация/плащане, а след 30 минути потокът е практически нулев.
const OFFICE_READ_WINDOW_MS = 30 * 60 * 1000;

export const alertUnpaidScan = functions.firestore
    .document("clients/{clientId}/scans/{scanId}")
    .onCreate(async (snap, context) => {
        const scan = snap.data() || {};
        const at = String(scan.at || "");
        if (!at) return;
        const clientId = context.params.clientId as string;
        const db = admin.firestore();

        // Сканиране от логнат служител (модератор/админ/инспектор) не е качване в
        // автобус — картата се чете в офиса, напр. при подновяване на абонамента.
        // Освен това чистим анонимния близнак: едно прочитане на картата може да
        // мине и през оверлея ТРАНЗИТ, и през профила, а ако Auth още не се е
        // възстановил, първият запис излиза анонимен и попада в отчета. Щом видим
        // служебно сканиране на същата карта в рамките на 90 s, махаме реда.
        if (scan.scannedBy || scan.role) {
            const near = await db.collection("unpaid_scans").where("clientId", "==", clientId).get();
            const atMs = new Date(at).getTime();
            const stale = near.docs.filter((d) => {
                const other = String(d.data().at || "");
                const ms = new Date(other).getTime();
                return isFinite(ms) && Math.abs(ms - atMs) <= TWIN_WINDOW_MS;
            });
            await Promise.all(stale.map((d) => d.ref.delete().catch(() => { /* ignore */ })));
            if (stale.length) console.log(`Премахнати ${stale.length} анонимни близнака за ${clientId}`);
            return;
        }

        // Отворена в браузър карта (пътник на телефона си) не е качване в автобус.
        // Пътуване е само прочитане от терминала — той не пише `source`.
        if (scan.source === "web") return;

        const scanId = context.params.scanId as string;
        // Един малък документ на нарушение, за да не се налага отчетът да чете
        // всички сканирания (13 849 за 30 дни, от които ~42 са без абонамент).
        // Идентификаторът е производен от пътя на сканирането → повторно изпълнение
        // на функцията презаписва същия ред, не създава дубликат.
        // Откъде е сканирането — терминалът, GPS-ът, какво е видял шофьорът — за да
        // се вижда в отчета на кой апарат и къде е била картата.
        const unpaidRef = db.collection("unpaid_scans").doc(`${clientId}__${scanId}`);
        const recordUnpaid = async (data: Record<string, unknown>) => {
            const device = await findDevice(db, scan).catch((): null => null);
            const origin = {
                ...pickOrigin(scan),
                ...(device ? { deviceId: device.id, deviceName: device.name, deviceMatch: device.match } : {}),
            };
            await unpaidRef
                .set({ clientId, scanId, at, month: at.slice(0, 7), route: String(scan.route || ""), ...origin, ...data },
                    { merge: true })
                .catch((err) => console.error("unpaid_scans write failed:", err));
            // attributeScanToDevice пише селото и линията на автобуса в сканирането и
            // допълва този ред — но ако е свършил преди реда да го има, ги взимаме оттам.
            const fresh = pickOrigin((await snap.ref.get()).data() || {});
            if (Object.keys(fresh).length) await unpaidRef.update(fresh).catch(() => { /* ignore */ });
            return { ...origin, ...fresh } as Record<string, unknown>;
        };

        // Другата посока на близнака: анонимният запис може да дойде ПРЕДИ служебния
        // (разликата е под секунда), затова изтриването по-горе не го хваща. Преди да
        // отбележим нарушение, проверяваме дали същата карта няма служебно сканиране
        // наблизо — така прочитането на картата в офиса (при създаване или подновяване
        // на абонамент) не влиза в отчета, независимо кой запис пристигне пръв.
        const hasStaffTwin = async () => {
            const all = await db.collection("clients").doc(clientId).collection("scans").get();
            const atMs = new Date(at).getTime();
            return all.docs.some((d) => {
                const other = d.data() || {};
                if (!(other.scannedBy || other.role)) return false;
                const ms = new Date(String(other.at || "")).getTime();
                return isFinite(ms) && Math.abs(ms - atMs) <= TWIN_WINDOW_MS;
            });
        };

        const clientRef = db.collection("clients").doc(clientId);
        const clientSnap = await clientRef.get();
        if (!clientSnap.exists) {
            // Сканиране върху изтрит профил — влиза в отчета, но няма кого да опишем.
            if (await hasStaffTwin()) return;
            await recordUnpaid({ reason: "unknown_client", name: "", cardNumber: "" });
            return;
        }
        const client = clientSnap.data() || {};

        // Валидност (огледало на TransitView): има ли плащане за месеца на сканирането
        // и не е ли анулирана. Служебните карти имат записи за всеки месец → валидни.
        const month = at.slice(0, 7);
        const renewalHistory = Array.isArray(client.renewalHistory) ? client.renewalHistory : [];
        const hasPaid = renewalHistory.some((rh: { month?: string }) => rh && rh.month === month);
        const isCanceled = client.isCanceled === true;
        if (hasPaid && !isCanceled) return; // валидно пътуване — без известие
        if (await hasStaffTwin()) return;   // прочитане на картата в офиса, не пътуване

        // Прочитане при създаване на профила или при подновяване на абонамента.
        // Новите карти се плащат за СЛЕДВАЩИЯ месец, затова сканирането в деня на
        // регистрацията иначе изглежда като пътуване без абонамент за текущия.
        const atMs = new Date(at).getTime();
        const officeMoments: string[] = [
            String(client.createdAt || ""),
            ...renewalHistory.map((rh: { date?: string }) => String((rh && rh.date) || "")),
        ].filter(Boolean);
        if (officeMoments.some((m) => {
            const ms = new Date(m).getTime();
            return isFinite(ms) && Math.abs(ms - atMs) <= OFFICE_READ_WINDOW_MS;
        })) return;

        const origin = await recordUnpaid({
            reason: !hasPaid ? "no_payment" : "canceled",
            name: String(client.name || ""),
            cardNumber: String(client.cardNumber || ""),
        });

        // Throttle per card (атомарно), за да не спами при чести сканирания.
        const now = Date.now();
        let shouldAlert = false;
        await db.runTransaction(async (tx) => {
            const fresh = await tx.get(clientRef);
            const last = (fresh.data()?.lastUnpaidAlertAt as number) || 0;
            if (now - last >= UNPAID_ALERT_THROTTLE_MS) {
                shouldAlert = true;
                tx.update(clientRef, { lastUnpaidAlertAt: now });
            }
        });
        if (!shouldAlert) return;

        // Абонирани админ устройства.
        const tokensSnap = await db.collection("admin_push_tokens").where("unpaidAlerts", "==", true).get();
        const tokens: string[] = [];
        tokensSnap.forEach((t) => { const tok = t.data().token; if (tok) tokens.push(tok); });
        if (tokens.length === 0) return;

        const name = String(client.name || "Без име");
        const rawCard = String(client.cardNumber || "");
        const cardNum = rawCard.replace(/^0+/, "") || rawCard;
        const route = String(scan.route || client.route || "");
        const timeStr = (() => {
            const d = new Date(at);
            return isNaN(d.getTime()) ? at : d.toLocaleTimeString("bg-BG", { timeZone: "Europe/Sofia", hour: "2-digit", minute: "2-digit" });
        })();
        const reason = !hasPaid ? "без платен абонамент" : "анулирана карта";
        const cardPart = cardNum ? ` (Карта № ${cardNum})` : "";
        const routePart = route ? ` по ${route}` : "";
        const where = String(origin.stop || origin.place || "");
        const devicePart = origin.deviceName ? `, терминал ${String(origin.deviceName)}` : "";
        const wherePart = where ? `, ${where}` : "";

        const message = {
            notification: {
                title: "🚨 Пътуване без абонамент",
                body: `${name}${cardPart} се качи${routePart} в ${timeStr} ч.${devicePart}${wherePart} — ${reason}.`,
            },
            webpush: {
                notification: {
                    title: "🚨 Пътуване без абонамент",
                    body: `${name}${cardPart} се качи${routePart} в ${timeStr} ч.${devicePart}${wherePart} — ${reason}.`,
                    icon: "https://darycommerce.com/pwa-icon.png",
                    badge: "https://darycommerce.com/favicon.png",
                    tag: `unpaid-${clientId}`,
                },
                fcmOptions: { link: "https://darycommerce.com/" },
            },
            android: { notification: { icon: "stock_white_24dp", color: "#ff5252" } },
            tokens,
        };

        const response = await admin.messaging().sendEachForMulticast(message);
        // Изчистване на невалидни токени.
        response.responses.forEach((res, i) => {
            if (!res.success) {
                const code = res.error?.code;
                if (code === "messaging/registration-token-not-registered" ||
                    code === "messaging/invalid-registration-token") {
                    tokensSnap.docs[i].ref.delete().catch(() => { /* ignore */ });
                }
            }
        });
    });

// ---- Изтощена батерия на терминал ----
const LOW_BATTERY = 20;
const CRITICAL_BATTERY = 10;
// Не по-често от веднъж на три часа за едно устройство.
const BATTERY_ALERT_THROTTLE_MS = 3 * 60 * 60 * 1000;

/**
 * Изпраща push известие, когато батерията на терминал СЛЕЗЕ под 20%
 * (и пак под 10%), без да е на зарядно. Прагът се брои за прекрачен САМО
 * при слизане под него — иначе пулсът на всеки две минути би пращал известие
 * при всяко записване.
 *
 * Собственият запис на `lastBatteryAlertAt` пак вдига функцията, но тогава
 * нивото преди и след е едно и също, тоест праг не е прекрачен и се излиза веднага.
 */
export const alertLowBattery = functions.firestore
    .document("devices/{deviceId}")
    .onWrite(async (change, context) => {
        if (!change.after.exists) return;
        const after = change.after.data() || {};
        const before = change.before.exists ? (change.before.data() || {}) : {};

        const level = typeof after.batteryLevel === "number" ? after.batteryLevel : null;
        if (level === null) return;
        if (after.batteryCharging === true) return;   // на зарядно — не е проблем

        const prevLevel = typeof before.batteryLevel === "number" ? before.batteryLevel : null;
        const prevCharging = before.batteryCharging === true;
        const crossed = (threshold: number) =>
            level <= threshold && (prevLevel === null || prevLevel > threshold || prevCharging);

        const critical = crossed(CRITICAL_BATTERY);
        if (!critical && !crossed(LOW_BATTERY)) return;

        const deviceId = context.params.deviceId as string;
        const db = admin.firestore();
        const deviceRef = db.collection("devices").doc(deviceId);

        const now = Date.now();
        let shouldAlert = false;
        await db.runTransaction(async (tx) => {
            const fresh = await tx.get(deviceRef);
            const last = (fresh.data()?.lastBatteryAlertAt as number) || 0;
            // Критичното ниво минава и през задръжката — тогава вече е важно.
            if (critical || now - last >= BATTERY_ALERT_THROTTLE_MS) {
                shouldAlert = true;
                tx.update(deviceRef, { lastBatteryAlertAt: now });
            }
        });
        if (!shouldAlert) return;

        const tokensSnap = await db.collection("admin_push_tokens").where("batteryAlerts", "==", true).get();
        const tokens: string[] = [];
        tokensSnap.forEach((t) => { const tok = t.data().token; if (tok) tokens.push(tok); });
        if (tokens.length === 0) return;

        const label = String(after.name || after.autoName || deviceId);
        const title = critical ? "Терминал пред изгасяне" : "Изтощена батерия";
        const body = critical
            ? `${label} е на ${level}% — включете го на зарядно веднага.`
            : `${label} е на ${level}% и не е на зарядно.`;

        const message = {
            notification: { title, body },
            webpush: {
                notification: {
                    title,
                    body,
                    icon: "https://darycommerce.com/pwa-icon.png",
                    badge: "https://darycommerce.com/favicon.png",
                    tag: `battery-${deviceId}`,
                },
                fcmOptions: { link: "https://darycommerce.com/" },
            },
            android: { notification: { icon: "stock_white_24dp", color: critical ? "#ff5252" : "#ff9800" } },
            tokens,
        };

        const response = await admin.messaging().sendEachForMulticast(message);
        response.responses.forEach((res, i) => {
            if (!res.success) {
                const code = res.error?.code;
                if (code === "messaging/registration-token-not-registered" ||
                    code === "messaging/invalid-registration-token") {
                    tokensSnap.docs[i].ref.delete().catch(() => { /* ignore */ });
                }
            }
        });
    });

// ---------------------------------------------------------------------------
// Кой терминал е чел тази карта и къде — и оттам на коя линия е апаратът.
//
// Как се познава апаратът — виж scanOrigin.ts. Тук резултатът отива на три
// места: в самото сканиране (историята на картата в сайта), в дневния списък
// на терминала (УСТРОЙСТВА) и в реда на отчета „без абонамент“, ако има такъв.
// ---------------------------------------------------------------------------

/** Таван на дневния документ, за да не опре в лимита от 1 MB. */
const MAX_DAY_SCANS = 500;

interface SeenScan {
    at: string;
    clientId: string;
    name: string;
    cardNumber: string;
    route: string;
    cardType: string;
    /** Няма платен месец или е анулирана — в УСТРОЙСТВА излиза в червено. */
    unpaid?: boolean;
    /** Проверена от списъка в терминала, без връзка. */
    offline?: boolean;
    lat?: number;
    lng?: number;
    place?: string;
}

/** Най-честата линия за деня. Картата носи СВОЯТА линия, не тази на автобуса,
 *  затова единичните чужди карти не бива да местят показанието. */
const dominantRoute = (routes: string[]): string => {
    const counts = new Map<string, number>();
    for (const r of routes) if (r) counts.set(r, (counts.get(r) || 0) + 1);
    let best = "";
    let bestN = 0;
    for (const [route, n] of counts) if (n > bestN) { best = route; bestN = n; }
    return best;
};

export const attributeScanToDevice = functions.firestore
    .document("clients/{clientId}/scans/{scanId}")
    .onCreate(async (snap, context) => {
        const scan = snap.data() || {};
        const at = String(scan.at || "");
        if (!at) return;

        // Карта, отворена в браузър, не идва от терминал.
        if (scan.source === "web") return;
        if (!isFinite(new Date(at).getTime())) return;

        const db = admin.firestore();
        const clientId = context.params.clientId as string;
        const scanId = context.params.scanId as string;
        const hasFix = typeof scan.lat === "number" && typeof scan.lng === "number";
        const [device, place] = await Promise.all([
            findDevice(db, scan),
            hasFix ? placeOf(db, scan.lat, scan.lng) : Promise.resolve({} as Awaited<ReturnType<typeof placeOf>>),
        ]);

        const origin: Record<string, unknown> = { ...place };
        if (device) {
            const client = (await db.doc(`clients/${clientId}`).get()).data() || {};
            const history = Array.isArray(client.renewalHistory) ? client.renewalHistory as Array<{ month?: string }> : [];
            const paid = history.some((h) => h && h.month === at.slice(0, 7)) && client.isCanceled !== true;

            const entry: SeenScan = {
                at,
                clientId,
                name: String(client.name || "").trim(),
                cardNumber: String(client.cardNumber || ""),
                route: String(scan.route || client.route || ""),
                cardType: String(client.cardType || ""),
                ...(paid ? {} : { unpaid: true }),
                ...(scan.check === "local" ? { offline: true } : {}),
                ...(hasFix ? { lat: scan.lat, lng: scan.lng } : {}),
                ...(place.place ? { place: place.place } : {}),
            };

            const day = at.slice(0, 10);
            const dayRef = device.ref.collection("seen").doc(day);
            const daySnap = await dayRef.get();
            const existing: SeenScan[] = daySnap.exists ? (daySnap.data()?.scans || []) : [];

            // Функцията може да се изпълни повторно при грешка в мрежата; същото
            // сканиране не бива да излезе два пъти в списъка.
            const already = existing.some((e) => e.at === at && e.clientId === clientId);

            if (!already && existing.length < MAX_DAY_SCANS) {
                await dayRef.set({
                    date: day,
                    updatedAt: at,
                    scans: admin.firestore.FieldValue.arrayUnion(entry),
                }, { merge: true });
            }

            const routes = already ? existing.map((e) => e.route) : [...existing.map((e) => e.route), entry.route];
            const route = dominantRoute(routes);
            if (route) {
                await device.ref.update({
                    currentRoute: route,
                    currentRouteAt: at,
                    currentRouteScans: routes.filter((r) => r === route).length,
                }).catch((err) => console.error("device currentRoute update failed:", err));
            }

            Object.assign(origin, {
                deviceId: device.id,
                deviceName: device.name,
                deviceMatch: device.match,
                ...(route ? { busRoute: route } : {}),
            });
        }
        if (Object.keys(origin).length === 0) return;

        // Историята на картата в сайта чете самото сканиране.
        await snap.ref.update(origin).catch((err) => console.error("scan origin not written:", err));
        // Ако сканирането вече е в отчета „без абонамент“, допълва и него. Ако
        // още го няма, alertUnpaidScan сам препрочита сканирането след записа си.
        await db.doc(`unpaid_scans/${clientId}__${scanId}`).update(origin).catch(() => { /* не е без абонамент */ });
    });

// ---------------------------------------------------------------------------
// Екраните на терминала, които не са пътуване (src/utils/terminalEvents.ts):
// картата не се прочете, непозната, няма връзка, вече сканирана, дублирана.
// Терминалът пише какво е прочел; тук се намира коя е картата — по кода, а ако
// той липсва или е сгрешен, по чипа — и се добавя името на апарата и мястото.
// Така в историята на картата личи и екранът, след който детето казва
// „излезе невалидна“.
// ---------------------------------------------------------------------------

/**
 * APK 1.4.6 took a failed look at a card that had just been read — as the
 * passenger lifted it away — for „не се прочете“: 163 of its first 179 such
 * signals came 2–3 s after a card was read on the same terminal, each after a
 * single look. A miss like that is marked `afterRead` and not shown. Both
 * times are from the terminal's own clock, so they compare. From the app
 * version below the reader no longer does it (DaryNfcPlugin), and a miss
 * right after another passenger's card is a real one.
 */
const MISS_FIXED_FROM = "2026.11.02.11.41";
const AFTER_READ_MS = 15 * 1000;

const readJustBefore = async (db: admin.firestore.Firestore, deviceId: string, at: string, lastScanAt: unknown) => {
    const t = Date.parse(at);
    if (!isFinite(t)) return false;
    const near = (iso: unknown) => {
        const s = Date.parse(String(iso || ""));
        return isFinite(s) && s <= t + 2000 && t - s <= AFTER_READ_MS;
    };
    if (near(lastScanAt)) return true;
    // The day's list of cards read is filled by attributeScanToDevice, which may
    // still be on its way — look once more a little later.
    for (let attempt = 0; attempt < 2; attempt++) {
        const seen = await db.doc(`devices/${deviceId}/seen/${at.slice(0, 10)}`).get();
        const scans = (seen.get("scans") as Array<{ at?: string }>) || [];
        if (scans.some((x) => near(x.at))) return true;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 4000));
    }
    return false;
};

export const describeTerminalEvent = functions.firestore
    .document("terminal_events/{eventId}")
    .onCreate(async (snap) => {
        const ev = snap.data() || {};
        const db = admin.firestore();
        const out: Record<string, unknown> = {};

        const deviceId = String(ev.deviceId || "");
        if (deviceId) {
            const d = await db.collection("devices").doc(deviceId).get();
            if (d.exists) out.deviceName = String(d.get("name") || d.get("autoName") || "").trim();
            if (ev.kind === "miss" && String(ev.app || "") < MISS_FIXED_FROM
                && await readJustBefore(db, deviceId, String(ev.at || ""), d.get("lastScanAt"))) {
                out.afterRead = true;
            }
        }

        const safeGet = async (col: string, id: string) => {
            try {
                return id ? await db.collection(col).doc(id).get() : null;
            } catch {
                return null;   // запазен или невалиден идентификатор
            }
        };
        let clientId = String(ev.clientId || "");
        if (!clientId && ev.readId) {
            const c = await safeGet("clients", String(ev.readId));
            if (c?.exists) clientId = c.id;
        }
        if (!clientId && ev.uid) {
            // Сгрешен или отрязан код, но чипът е познат — картата е регистрирана.
            const m = await safeGet("nfc_uids", String(ev.uid).toUpperCase());
            if (m?.exists) clientId = String(m.get("clientId") || "");
        }
        if (clientId) {
            const c = await safeGet("clients", clientId);
            if (c?.exists) {
                Object.assign(out, {
                    clientId,
                    clientName: String(c.get("name") || "").trim(),
                    cardNumber: String(c.get("cardNumber") || ""),
                });
            }
        }
        if (typeof ev.lat === "number" && typeof ev.lng === "number") Object.assign(out, await placeOf(db, ev.lat, ev.lng));
        if (Object.keys(out).length) await snap.ref.update(out);
    });

/**
 * Ново инсталиране на същия терминал (изтрити данни, преинсталиране) — по
 * ANDROID_ID или TID-а от myPOS. Новият ред взима името, което админът е дал
 * на стария, а старият се отбелязва като заменен. Пуска се само когато
 * идентичността на апарата се появи или смени — пулсът на всеки две минути
 * минава веднага.
 */
export const linkReinstalledTerminal = functions.firestore
    .document("devices/{deviceId}")
    .onWrite(async (change, context) => {
        if (!change.after.exists) return;
        const after = change.after.data() || {};
        const before = change.before.exists ? (change.before.data() || {}) : {};
        if (before.hwId === after.hwId && before.tid === after.tid) return;

        const db = admin.firestore();
        const deviceId = context.params.deviceId as string;
        const others = new Map<string, admin.firestore.QueryDocumentSnapshot>();
        for (const field of ["hwId", "tid"]) {
            const value = String(after[field] || "");
            if (!value) continue;
            const same = await db.collection("devices").where(field, "==", value).get();
            same.docs.forEach((d) => { if (d.id !== deviceId && !d.get("replacedBy")) others.set(d.id, d); });
        }
        if (!others.size) return;

        const previous = [...others.values()]
            .sort((a, b) => String(b.get("lastSeen") || "").localeCompare(String(a.get("lastSeen") || "")));
        const named = previous.find((d) => String(d.get("name") || "").trim());
        if (named && !String(after.name || "").trim()) {
            await change.after.ref.update({ name: named.get("name") });
        }
        await Promise.all(previous.map((d) => d.ref.update({ replacedBy: deviceId }).catch(() => { /* ignore */ })));
        console.log(`Терминал ${deviceId} е ново инсталиране на ${previous.map((d) => d.id).join(", ")}`);
    });

// ─────────────────────────────────────────────────────────────────────────────
// Наредба Н-7 — данните за Националната точка за достъп
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Публичен адрес, който НТД тегли сама:
 *   gtfs/darycard.zip        разписанията (GTFS)
 *   gtfs/darycard.json       какво влезе и какво остана отвън, и защо
 *   gtfs/darycard-rt.pb      автобусите в реално време (GTFS-Realtime)
 *   gtfs/darycard-rt.json    същото, четимо, с това как е разпознат всеки курс
 *
 * Сайтът е на GitHub Pages и не може да пренасочи път към функция, затова НТД
 * получава адреса на самата функция (us-central1-darycard-6e8e7.cloudfunctions.net/gtfs/…).
 */
export const gtfs = functions.https.onRequest(async (req, res) => {
    const last = decodeURIComponent(req.path.split("/").filter(Boolean).pop() || "").toLowerCase();
    res.set("Access-Control-Allow-Origin", "*");
    if (last === "darycard-rt.pb" || last === "darycard-rt.json") {
        try {
            const built = await buildRealtime();
            // Positions are thirty seconds apart; a copy kept longer would hide one.
            res.set("Cache-Control", "public, max-age=10, s-maxage=15");
            if (last.endsWith(".json")) {
                res.json({ generatedAt: new Date(built.generatedAt).toISOString(), vehicles: built.vehicles, disruptions: built.disruptions });
                return;
            }
            res.set("Content-Type", "application/x-protobuf");
            res.send(Buffer.from(encodeRealtime(built)));
        } catch (e) {
            console.error("gtfs-rt failed", e);
            res.status(500).send("Error");
        }
        return;
    }
    if (last !== "darycard.zip" && last !== "darycard.json") { res.status(404).send("Not found"); return; }
    try {
        const { files, report } = await buildGtfs();
        res.set("Cache-Control", "public, max-age=300, s-maxage=600");
        if (last.endsWith(".json")) { res.json(report); return; }
        res.set("Content-Type", "application/zip");
        res.set("Content-Disposition", 'attachment; filename="darycard-gtfs.zip"');
        res.send(Buffer.from(zipGtfs(files)));
    } catch (e) {
        console.error("gtfs failed", e);
        res.status(500).send("Error");
    }
});

/**
 * Червеният бутон на терминала: отменен курс или смущение, подадено от шофьора.
 * Без логване (шофьорът не влиза) — доверието е в терминала: приема се само от
 * устройство, на което админът е дал име в УСТРОЙСТВА. Виж disruptions.ts.
 */
export const reportDisruption = functions.https.onCall(async (data: DisruptionRequest) => {
    try {
        return await handleDisruption(data || {});
    } catch (e) {
        console.error("reportDisruption failed", e);
        return { ok: false, error: "Сигналът не беше приет. Опитайте отново." };
    }
});

/**
 * Спирките от качванията: къде терминалите четат карти и продават билети.
 * Пуска го админът от Разписания (и самото табло, ако от последното пускане
 * са минали 12 часа). Виж stopLocator.ts.
 */
export const locateStopsNow = functions
    .runWith({ timeoutSeconds: 300, memory: "512MB" })
    .https.onCall(async (_data, context) => {
        const uid = context.auth?.uid;
        if (!uid) throw new functions.https.HttpsError("unauthenticated", "Трябва да сте влезли в системата.");
        const caller = await admin.firestore().doc(`users/${uid}`).get();
        if (caller.data()?.role !== "admin") {
            throw new functions.https.HttpsError("permission-denied", "Само администратор.");
        }
        return await locateStops();
    });

/**
 * Часовете на пристигане от пътя на автобусите — само предложения, нищо не се
 * записва. Виж stopTimes.ts; одобряват се в Разписания.
 */
export const suggestTimesNow = functions
    .runWith({ timeoutSeconds: 300, memory: "1GB" })
    .https.onCall(async (_data, context) => {
        const uid = context.auth?.uid;
        if (!uid) throw new functions.https.HttpsError("unauthenticated", "Трябва да сте влезли в системата.");
        const caller = await admin.firestore().doc(`users/${uid}`).get();
        if (caller.data()?.role !== "admin") {
            throw new functions.https.HttpsError("permission-denied", "Само администратор.");
        }
        return await suggestTimes();
    });

/**
 * Трасетата на линиите за shapes.txt — виж lineShapes.ts. Строи само новите и
 * тези със сменени спирки; `left` > 0 значи, че трябва да се извика пак.
 */
export const buildShapesNow = functions
    .runWith({ timeoutSeconds: 540, memory: "1GB" })
    .https.onCall(async (data, context) => {
        const uid = context.auth?.uid;
        if (!uid) throw new functions.https.HttpsError("unauthenticated", "Трябва да сте влезли в системата.");
        const caller = await admin.firestore().doc(`users/${uid}`).get();
        if (caller.data()?.role !== "admin") {
            throw new functions.https.HttpsError("permission-denied", "Само администратор.");
        }
        return await buildShapes(data?.all === true);
    });

/**
 * Списъкът с картите за проверка без връзка (Наредба Н-7, приложение № 3) —
 * само за терминал с име от УСТРОЙСТВА. Виж cardList.ts.
 */
export const cardList = functions
    .runWith({ memory: "512MB" })
    .https.onRequest(async (req, res) => {
        res.set("Access-Control-Allow-Origin", "*");
        res.set("Access-Control-Allow-Headers", "If-None-Match");
        res.set("Access-Control-Expose-Headers", "ETag");
        if (req.method === "OPTIONS") { res.status(204).send(""); return; }
        try {
            const device = String(req.query.device || "");
            if (!(await trustedDevice(device))) { res.status(403).json({ error: "Терминалът няма име в УСТРОЙСТВА." }); return; }
            if (req.path.replace(/\/+$/, "").endsWith("/photos")) {
                const ids = String(req.query.ids || "").split(",").map(x => x.trim()).filter(x => /^[A-Za-z0-9_-]{1,40}$/.test(x));
                res.set("Cache-Control", "private, max-age=0");
                res.json(await cardPhotos(ids));
                return;
            }
            const { version, body, gzipped } = await buildCardList();
            res.set("ETag", `"${version}"`);
            res.set("Cache-Control", "private, max-age=0");
            if (req.get("If-None-Match") === `"${version}"`) { res.status(304).send(""); return; }
            res.set("Content-Type", "application/json; charset=utf-8");
            res.set("Vary", "Accept-Encoding");
            if (/gzip/.test(req.get("Accept-Encoding") || "")) {
                res.set("Content-Encoding", "gzip");
                res.send(gzipped);
                return;
            }
            res.send(body);
        } catch (e) {
            console.error("cardList failed", e);
            res.status(500).send("Error");
        }
    });

/**
 * Поддържа лекия списък на клиентите (`clients_index`), който `/admin` слуша
 * вместо цялата колекция. Виж clientIndex.ts.
 *
 * Пише само когато се е променило нещо, което списъкът показва. Сканиране пипа
 * единствено броячите, а те не са в списъка — тогава функцията излиза, без да
 * прочете или запише каквото и да е. Това са около 1 500 събития на ден.
 */
export const mirrorClientIndex = functions.firestore
    .document("clients/{clientId}")
    .onWrite(async (change, context) => {
        const before = change.before.exists ? change.before.data() : undefined;
        const after = change.after.exists ? change.after.data() : undefined;
        if (!indexChanged(before, after)) return;
        await mirrorClient(admin.firestore(), context.params.clientId);
    });

/**
 * Прави лекия списък наново от `clients`. Само за администратор — за първото
 * попълване и ако списъкът изостане (например след спрени функции).
 */
export const rebuildClientIndexNow = functions
    .runWith({ timeoutSeconds: 300, memory: "512MB" })
    .https.onCall(async (_data, context) => {
        const uid = context.auth?.uid;
        if (!uid) throw new functions.https.HttpsError("unauthenticated", "Трябва да сте влезли в системата.");
        const caller = await admin.firestore().doc(`users/${uid}`).get();
        if (caller.data()?.role !== "admin") {
            throw new functions.https.HttpsError("permission-denied", "Само администратор.");
        }
        return await rebuildClientIndex(admin.firestore());
    });

/**
 * Поддържа дневното обобщение на сканиранията (`scan_days`), от което ТАБЛО
 * чете КОНТРОЛ НА ЗЛОУПОТРЕБИ вместо да тегли всички сканирания за 14 дни.
 * Виж scanDays.ts.
 *
 * onWrite, а не onCreate: името на терминала идва с отделна промяна малко след
 * създаването (attributeScanToDevice) и трябва да стигне до обобщението.
 * Промяна, която не засяга нищо от записа в обобщението, излиза без четене.
 */
export const summarizeScanDay = functions.firestore
    .document("clients/{clientId}/scans/{scanId}")
    .onWrite(async (change, context) => {
        const before = change.before.exists ? entryOf(change.before.data() || {}) : null;
        const after = change.after.exists ? entryOf(change.after.data() || {}) : null;
        if (change.before.exists && change.after.exists && isDeepStrictEqual(before, after)) return;
        await syncScan(admin.firestore(), context.params.clientId, context.params.scanId,
            [before ? dayOf(before.at) : null, after ? dayOf(after.at) : null]);
    });
