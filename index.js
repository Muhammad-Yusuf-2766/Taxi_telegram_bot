require('dotenv').config()

const { Telegraf, Markup } = require('telegraf')
const db = require('./db')

const bot = new Telegraf(process.env.BOT_TOKEN)

// ===== Admin tekshirish =====
const ADMIN_IDS = (process.env.ADMIN_IDS || '')
	.split(',')
	.map(x => x.trim())
	.filter(Boolean)
	.map(Number)

function isAdmin(ctx) {
	return ADMIN_IDS.includes(ctx.from?.id)
}

function isAdminId(userId) {
	return ADMIN_IDS.includes(Number(userId))
}

// ===== Menular =====
const mainMenu = Markup.keyboard([["📢 E'lon qo'shish", "📋 Aktiv e'lonlar"]])
	.resize()
	.oneTime(false)

// ===== User state (session o‘rniga) =====
const userState = new Map()

function getState(ctx) {
	const userId = ctx.from?.id
	if (!userId)
		return { step: null, adDraft: {}, editingAdId: null, cleanupIds: [] }

	if (!userState.has(userId)) {
		userState.set(userId, {
			step: null,
			adDraft: {},
			editingAdId: null,
			cleanupIds: [],
		})
	}
	return userState.get(userId)
}

function resetWizard(ctx) {
	const st = getState(ctx)
	st.step = null
	st.adDraft = {}
	st.cleanupIds = []
}

function trackUserMessage(ctx, st) {
	if (ctx.message?.message_id) st.cleanupIds.push(ctx.message.message_id)
}

async function replyTrack(ctx, st, text, extra = {}) {
	const m = await ctx.reply(text, extra)
	st.cleanupIds.push(m.message_id)
	return m
}

async function cleanupWizardMessages(ctx, st) {
	const chatId = ctx.chat.id
	const ids = [...new Set(st.cleanupIds)].reverse()

	for (const id of ids) {
		try {
			await bot.telegram.deleteMessage(chatId, id)
		} catch (e) {}
	}
	st.cleanupIds = []
}

// ===== Interval timerlar =====
const timers = new Map() // adId -> intervalId

/**
 * contentType:
 * - "broadcast": guruh/kanallarga yuboriladigan post (loop ko'rinmaydi)
 * - "admin": admin aktiv e'lonlar ro'yxati (loop ko'rinadi)
 */
function formatAd(ad, contentType = 'broadcast') {
	const phoneLine = ad.driver_phone ? `📞 Tel: ${ad.driver_phone}` : ''
	const tgLine = ad.driver_tg ? `💬 Telegram: ${ad.driver_tg}` : ''
	const loopLine = contentType === 'admin' ? `🔁 ${ad.loop_minutes}-minut` : ''

	// ✅ Har bir “field”dan keyin 1 bo'sh qator bo‘lsin:
	// Demak: satr + "\n\n"
	const parts = [
		"🚕 Taxi E'lon",
		`${ad.from_place}dan - ${ad.to_place}ga`,
		`🕒 ${ad.depart_time} da ketamiz`,
		`👥 ${ad.missing_seats}-ta odam kam`,
		`🚘 ${ad.car_type}`,
		phoneLine,
		tgLine,
		loopLine, // faqat admin ko‘rganda chiqadi
	].filter(Boolean)

	return parts.join('\n\n') // ✅ har bir qatordan keyin bo‘sh qator
}

// ===== Chats =====
function upsertChat(chat) {
	const chatId = chat.id
	const type = chat.type
	const title = chat.title || chat.username || ''

	db.prepare(
		`
    INSERT INTO chats (chat_id, type, title, added_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET
      type=excluded.type,
      title=excluded.title
  `
	).run(chatId, type, title, new Date().toISOString())
}

function getAllChats() {
	return db
		.prepare('SELECT chat_id FROM chats')
		.all()
		.map(r => r.chat_id)
}

/**
 * ✅ 2) Loop paytida adminga yubormaslik
 * Admin ID lariga teng bo'lgan chat_id'larni skip qilamiz (private chat = userId)
 */
async function broadcastAd(ad) {
	const chatIds = getAllChats()
	const text = formatAd(ad, 'broadcast')

	for (const chatId of chatIds) {
		// ✅ adminning private chatiga yubormaymiz
		if (isAdminId(chatId)) continue

		try {
			await bot.telegram.sendMessage(chatId, text)
		} catch (e) {}
	}
}

function stopAdLoop(adId) {
	const t = timers.get(adId)
	if (t) clearInterval(t)
	timers.delete(adId)
}

function startAdLoop(ad) {
	stopAdLoop(ad.id)

	const intervalMs = ad.loop_minutes * 60 * 1000

	const intervalId = setInterval(() => {
		const fresh = db.prepare('SELECT * FROM ads WHERE id=?').get(ad.id)
		if (!fresh || fresh.is_active !== 1) {
			stopAdLoop(ad.id)
			return
		}
		broadcastAd(fresh)
	}, intervalMs)

	timers.set(ad.id, intervalId)
}

function loadActiveAdsOnStartup() {
	const ads = db.prepare('SELECT * FROM ads WHERE is_active=1').all()
	for (const ad of ads) startAdLoop(ad)
}

// ===== Error catcher =====
bot.catch(err => {
	console.error('BOT ERROR:', err)
})

// ===== Chatga qo‘shilganda saqlash =====
bot.on('my_chat_member', ctx => {
	const upd = ctx.update.my_chat_member
	const chat = upd.chat
	const newStatus = upd.new_chat_member?.status

	if (['member', 'administrator'].includes(newStatus)) upsertChat(chat)
})

bot.on('new_chat_members', ctx => {
	const me = ctx.message.new_chat_members.find(m => m.is_bot)
	if (me) upsertChat(ctx.chat)
})

// ===== /id =====
bot.command('id', ctx => ctx.reply(`Sizning user_id: ${ctx.from.id}`))

// ===== /cancel =====
bot.command('cancel', async ctx => {
	const st = getState(ctx)
	await cleanupWizardMessages(ctx, st)
	resetWizard(ctx)
	st.editingAdId = null
	return ctx.reply('✅ Bekor qilindi.', mainMenu)
})

// ===== /start =====
bot.start(ctx => {
	const st = getState(ctx)
	resetWizard(ctx)
	st.editingAdId = null

	if (!isAdmin(ctx)) {
		return ctx.reply('Kechirasiz, siz admin emassiz.', Markup.removeKeyboard())
	}

	return ctx.reply('Admin menyu:', mainMenu)
})

// ===== Menyu =====
bot.hears("📢 E'lon qo'shish", async ctx => {
	if (!isAdmin(ctx)) return ctx.reply('Kechirasiz, siz admin emassiz.')

	const st = getState(ctx)
	await cleanupWizardMessages(ctx, st)
	resetWizard(ctx)

	st.editingAdId = null
	st.step = 'from'

	return replyTrack(ctx, st, '1/8: Qayerdan? (masalan: Toshkent)')
})

bot.hears("📋 Aktiv e'lonlar", ctx => {
	if (!isAdmin(ctx)) return ctx.reply('Kechirasiz, siz admin emassiz.')

	const ads = db
		.prepare(
			'SELECT * FROM ads WHERE admin_id=? AND is_active=1 ORDER BY id DESC'
		)
		.all(ctx.from.id)

	if (ads.length === 0) return ctx.reply("Sizda aktiv e'lon yo'q.")

	for (const ad of ads) {
		const kb = Markup.inlineKeyboard([
			Markup.button.callback('✏️ Yangilash', `ad_edit:${ad.id}`),
			Markup.button.callback('🗑 Yakunlash', `ad_delete:${ad.id}`),
		])

		// ✅ admin ko‘rganda loop ham ko‘rinsin
		ctx.reply(formatAd(ad, 'admin'), { ...kb })
	}
})

// ===== Inline: Yakunlash =====
bot.action(/^ad_delete:(\d+)$/, async ctx => {
	if (!isAdmin(ctx)) return ctx.answerCbQuery('Admin emassiz.')

	const adId = Number(ctx.match[1])
	const ad = db.prepare('SELECT * FROM ads WHERE id=?').get(adId)

	if (!ad || ad.admin_id !== ctx.from.id) {
		return ctx.answerCbQuery("Topilmadi yoki ruxsat yo'q.")
	}

	stopAdLoop(adId)
	db.prepare('DELETE FROM ads WHERE id=?').run(adId)

	await ctx.answerCbQuery("✅ E'lon yakunlandi (o'chirildi).")
	try {
		await ctx.deleteMessage()
	} catch (e) {}
})

// ===== Inline: Yangilash (loop minut) =====
bot.action(/^ad_edit:(\d+)$/, async ctx => {
	if (!isAdmin(ctx)) return ctx.answerCbQuery('Admin emassiz.')

	const adId = Number(ctx.match[1])
	const ad = db.prepare('SELECT * FROM ads WHERE id=?').get(adId)

	if (!ad || ad.admin_id !== ctx.from.id) {
		return ctx.answerCbQuery("Topilmadi yoki ruxsat yo'q.")
	}

	const st = getState(ctx)
	resetWizard(ctx)
	st.editingAdId = adId

	await ctx.answerCbQuery('Loop minutni yangilang')
	return ctx.reply(`✏️ Yangi loop minut kiriting (hozir: ${ad.loop_minutes}):`)
})

// ===== Text handler =====
bot.on('text', async ctx => {
	if (!isAdmin(ctx)) return

	const st = getState(ctx)
	const msg = ctx.message.text.trim()

	// 1) Edit mode
	if (st.editingAdId) {
		const adId = st.editingAdId
		const m = Number(msg)

		if (!Number.isInteger(m) || m < 1 || m > 1440) {
			return ctx.reply(
				"Iltimos, 1..1440 oralig'ida minut kiriting. Masalan: 10"
			)
		}

		const ad = db.prepare('SELECT * FROM ads WHERE id=?').get(adId)
		if (!ad || ad.admin_id !== ctx.from.id) {
			st.editingAdId = null
			return ctx.reply("E'lon topilmadi yoki ruxsat yo'q.")
		}

		db.prepare('UPDATE ads SET loop_minutes=? WHERE id=?').run(m, adId)

		const fresh = db.prepare('SELECT * FROM ads WHERE id=?').get(adId)
		if (fresh?.is_active === 1) startAdLoop(fresh)

		st.editingAdId = null
		return ctx.reply('✅ Loop vaqti yangilandi.', mainMenu)
	}

	// 2) Wizard mode
	if (!st.step) return

	trackUserMessage(ctx, st)
	const d = st.adDraft || (st.adDraft = {})

	if (st.step === 'from') {
		d.from_place = msg
		st.step = 'to'
		return replyTrack(ctx, st, '2/8: Qayerga? (masalan: Xonobod)')
	}

	if (st.step === 'to') {
		d.to_place = msg
		st.step = 'time'
		return replyTrack(ctx, st, '3/8: Qachon ketiladi? (masalan: bugun 16:00)')
	}

	if (st.step === 'time') {
		d.depart_time = msg
		st.step = 'seats'
		return replyTrack(ctx, st, '4/8: Nechta odam kam? (faqat son: 1,2,3...)')
	}

	if (st.step === 'seats') {
		const n = Number(msg)
		if (!Number.isInteger(n) || n < 0 || n > 10) {
			return replyTrack(ctx, st, "Iltimos, to'g'ri son kiriting. Masalan: 2")
		}
		d.missing_seats = n
		st.step = 'car'
		return replyTrack(ctx, st, '5/8: Mashina turi? (masalan: Kobalt)')
	}

	if (st.step === 'car') {
		d.car_type = msg
		st.step = 'phone'
		return replyTrack(ctx, st, '6/8: Haydovchi tel? (masalan: +998901234567)')
	}

	if (st.step === 'phone') {
		d.driver_phone = msg
		st.step = 'tg'
		return replyTrack(ctx, st, '7/8: Haydovchi telegram? (masalan: @username)')
	}

	if (st.step === 'tg') {
		d.driver_tg = msg.startsWith('') ? msg : `@${msg}`
		st.step = 'loop'
		return replyTrack(
			ctx,
			st,
			"8/8: E'lon loop vaqti (daqiqada)? (masalan: 10)"
		)
	}

	if (st.step === 'loop') {
		const m = Number(msg)
		if (!Number.isInteger(m) || m < 1 || m > 1440) {
			return replyTrack(
				ctx,
				st,
				"Iltimos, 1..1440 oralig'ida minut kiriting. Masalan: 10"
			)
		}
		d.loop_minutes = m

		const stmt = db.prepare(`
      INSERT INTO ads (
        admin_id, from_place, to_place, depart_time, missing_seats, car_type,
        loop_minutes, driver_phone, driver_tg, is_active, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `)

		const info = stmt.run(
			ctx.from.id,
			d.from_place,
			d.to_place,
			d.depart_time,
			d.missing_seats,
			d.car_type,
			d.loop_minutes,
			d.driver_phone || null,
			d.driver_tg || null,
			new Date().toISOString()
		)

		const ad = db
			.prepare('SELECT * FROM ads WHERE id=?')
			.get(info.lastInsertRowid)

		// Loop yuborish (admin chatiga yubormaydi)
		broadcastAd(ad)
		startAdLoop(ad)

		await cleanupWizardMessages(ctx, st)
		resetWizard(ctx)

		return ctx.reply(
			"✅ E'lon qo'shildi va avtomatik yuborish boshlandi.",
			mainMenu
		)
	}
})

// ===== Start =====
loadActiveAdsOnStartup()

bot.launch()
console.log('Bot started.')

process.once('SIGINT', () => bot.stop('SIGINT'))
process.once('SIGTERM', () => bot.stop('SIGTERM'))
