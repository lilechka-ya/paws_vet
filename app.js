const express = require('express');
const path = require('path');
const db = require('./db');
const session = require('express-session');
const crypto = require('crypto');
const { promisify } = require('util');
const { randomUUID } = require('crypto');
const bcrypt = require('bcrypt');
const scrypt = promisify(crypto.scrypt);

// Новые пароли хэшируются библиотекой bcrypt.
async function hashPassword(password) {
    return bcrypt.hash(password, 12);
}

async function verifyPassword(password, storedPassword) {
    if (!storedPassword) return { valid: false, needsRehash: false };

    // Пароли, уже сохранённые через bcrypt.
    if (storedPassword.startsWith('$2a$') || storedPassword.startsWith('$2b$') || storedPassword.startsWith('$2y$')) {
        try {
            return { valid: await bcrypt.compare(password, storedPassword), needsRehash: false };
        } catch {
            return { valid: false, needsRehash: false };
        }
    }
}
const app = express();
const PORT = 3000;

app.set('view engine', 'ejs');

// Из документации Express: парсинг данных форм и JSON
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// Из документации express-session: настройка сессий
app.use(session({
    secret: 'lapki_secret_key', // Секретный ключ для шифрования cookie
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 24 * 60 * 60 * 1000 } // Время жизни сессии (1 день)
}));

// Промежуточное ПО (middleware) Express: пробрасываем данные пользователя во все EJS-шаблоны
app.use((req, res, next) => {
    res.locals.user = req.session.user || null;
    res.locals.cartCount = (req.session.cart || []).length;
    next();
});

// Статика из документации Express
app.use(express.static('public'));
app.use('/css', express.static(path.join(__dirname, 'node_modules/bootstrap/dist/css')));
app.use('/js', express.static(path.join(__dirname, 'node_modules/bootstrap/dist/js')));

// GET Маршруты страниц
app.get('/', (req, res) => {
    res.render('index', { title: 'Главная' });
});

// Каталог услуг: сортировка и фильтрация выполняются в PostgreSQL
app.get('/catalog', async (req, res) => {
    const sortOptions = {
        newest: 's.created_at DESC, s.id DESC',
        name: 's.name ASC',
        price_asc: 's.price ASC, s.name ASC',
        price_desc: 's.price DESC, s.name ASC'
    };
    const sort = sortOptions[req.query.sort] ? req.query.sort : 'newest';
    const categoryId = req.query.category ? Number(req.query.category) : null;

    try {
        const categories = await db.any('SELECT id, name FROM categories ORDER BY name ASC');
        const services = await db.any(
            `SELECT s.id, s.name, s.price, s.image, s.created_at, c.name AS category_name
             FROM services s
             JOIN categories c ON c.id = s.category_id
             WHERE ($1::int IS NULL OR s.category_id = $1)
             ORDER BY ${sortOptions[sort]}`,
            [Number.isInteger(categoryId) && categoryId > 0 ? categoryId : null]
        );
        res.render('catalog', { title: 'Каталог услуг', services, categories, sort, selectedCategory: categoryId });
    } catch (error) {
        console.error('Ошибка загрузки каталога:', error);
        res.status(500).send('Не удалось загрузить каталог. Проверьте, что SQL-скрипт database.sql выполнен.');
    }
});

// Подробная страница услуги
app.get('/services/:id', async (req, res) => {
    try {
        const service = await db.oneOrNone(
            `SELECT s.*, c.name AS category_name
             FROM services s JOIN categories c ON c.id = s.category_id
             WHERE s.id = $1`,
            [Number(req.params.id)]
        );
        if (!service) return res.status(404).send('Услуга не найдена. <a href="/catalog">Вернуться в каталог</a>');
        res.render('service', { title: service.name, service });
    } catch (error) {
        console.error('Ошибка загрузки услуги:', error);
        res.status(500).send('Не удалось загрузить услугу. Проверьте структуру базы данных.');
    }
});


// Корзина хранится в сессии пользователя: отдельная таблица для неё не нужна.
app.get('/cart', async (req, res) => {
    try {
        const ids = req.session.cart || [];
        const services = ids.length
            ? await db.any(
                `SELECT id, name, price, image, duration_minutes
                 FROM services WHERE id = ANY($1::int[]) ORDER BY name`,
                [ids]
              )
            : [];
        const total = services.reduce((sum, item) => sum + Number(item.price), 0);
        res.render('cart', { title: 'Корзина', services, total });
    } catch (error) {
        console.error('Ошибка загрузки корзины:', error);
        res.status(500).send('Не удалось загрузить корзину.');
    }
});

app.post('/cart/add/:id', async (req, res) => {
    try {
        const id = Number(req.params.id);
        const service = await db.oneOrNone('SELECT id FROM services WHERE id = $1', [id]);
        if (!service) return res.status(404).send('Услуга не найдена.');
        req.session.cart = req.session.cart || [];
        if (!req.session.cart.includes(id)) req.session.cart.push(id);
        res.redirect('/cart');
    } catch (error) {
        console.error('Ошибка добавления услуги:', error);
        res.status(500).send('Не удалось добавить услугу в корзину.');
    }
});

app.post('/cart/remove/:id', (req, res) => {
    const id = Number(req.params.id);
    req.session.cart = (req.session.cart || []).filter(serviceId => serviceId !== id);
    res.redirect('/cart');
});

app.post('/cart/clear', (req, res) => {
    req.session.cart = [];
    res.redirect('/cart');
});

// Оформление заявки. Для создания заявки пользователь должен войти в аккаунт.
app.post('/cart/checkout', async (req, res) => {
    if (!req.session.user) {
        return res.status(401).json({ error: 'Для оформления заявки необходимо войти в аккаунт.' });
    }

    const { date, time, breed, reason, password } = req.body;
    const ids = req.session.cart || [];
    if (!ids.length) return res.status(400).json({ error: 'Корзина пуста.' });
    if (!date || !time || !breed || !reason || !password) {
        return res.status(400).json({ error: 'Заполните все поля формы.' });
    }

    const start = new Date(`${date}T${time}:00`);
    if (Number.isNaN(start.getTime()) || start <= new Date()) {
        return res.status(400).json({ error: 'Выберите дату и время в будущем.' });
    }

    try {
        const user = await db.oneOrNone('SELECT id, password FROM users WHERE id = $1', [req.session.user.id]);
        if (!user) return res.status(401).json({ error: 'Пользователь не найден. Войдите повторно.' });

        const passwordCheck = await verifyPassword(password, user.password);
        if (!passwordCheck || !passwordCheck.valid) {
            return res.status(400).json({ error: 'Неверный пароль. Проверьте введённые данные.' });
        }

        const services = await db.any(
            `SELECT id, name, duration_minutes FROM services
             WHERE id = ANY($1::int[]) ORDER BY array_position($1::int[], id)`,
            [ids]
        );
        if (services.length !== ids.length) {
            return res.status(400).json({ error: 'Одна или несколько услуг больше недоступны. Обновите корзину.' });
        }

        const orderId = randomUUID();
        await db.tx(async t => {
            // Услуги из одной корзины планируются последовательно.
            let currentStart = new Date(start);
            for (const service of services) {
                const duration = Number(service.duration_minutes);
                if (!Number.isFinite(duration) || duration <= 0) {
                    throw new Error(`Для услуги «${service.name}» не указана корректная длительность.`);
                }
                const currentEnd = new Date(currentStart.getTime() + duration * 60000);

                const conflict = await t.oneOrNone(
                    `SELECT id FROM appointments
                     WHERE service_id = $1
                       AND status <> 'cancelled'
                       AND start_at < $3
                       AND end_at > $2
                     LIMIT 1`,
                    [service.id, currentStart, currentEnd]
                );
                if (conflict) {
                    const err = new Error(`Услуга «${service.name}» уже занята на выбранное время. Выберите другое время.`);
                    err.code = 'TIME_CONFLICT';
                    throw err;
                }

                await t.none(
                    `INSERT INTO appointments
                     (user_id, service_id, start_at, end_at, pet_breed, reason, status, order_id, order_created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, 'new', $7, NOW())`,
                    [user.id, service.id, currentStart, currentEnd, breed, reason.trim(), orderId]
                );
                currentStart = currentEnd;
            }
        });

        req.session.cart = [];
        return res.json({ message: 'Заявка успешно отправлена! Мы свяжемся с вами для подтверждения записи.' });
    } catch (error) {
        if (error.code === 'TIME_CONFLICT') {
            return res.status(409).json({ error: error.message });
        }
        // PostgreSQL exclusion constraint — дополнительная защита от одновременного бронирования.
        if (error.code === '23P01') {
            return res.status(409).json({ error: 'Это время только что заняли. Пожалуйста, выберите другое.' });
        }
        console.error('Ошибка оформления заявки:', error);
        res.status(500).json({ error: error.message || 'Не удалось оформить заявку. Попробуйте ещё раз.' });
    }
});

app.get('/contacts', (req, res) => {
    res.render('contacts', { title: 'Контакты' });
});

app.get('/register', (req, res) => {
    res.render('register', { title: 'Регистрация' });
});

app.get('/auth', (req, res) => {
    res.render('auth', { title: 'Авторизация' });
});

// Личный кабинет: показываем заявки пользователя от новых к старым.
app.get('/profile', async (req, res) => {
    if (!req.session.user) {
        return res.redirect('/auth');
    }
    try {
        const orders = await db.any(
            `SELECT a.id, a.order_id, a.service_id, s.name AS service_name, a.start_at,
                    a.end_at, a.status, a.pet_breed, a.reason, a.rejection_reason
             FROM appointments a
             JOIN services s ON s.id = a.service_id
             WHERE a.user_id = $1
             ORDER BY a.start_at DESC, a.id DESC`,
            [req.session.user.id]
        );
        res.render('profile', { title: 'Личный кабинет', orders });
    } catch (error) {
        console.error('Ошибка загрузки личного кабинета:', error);
        res.status(500).send('Не удалось загрузить ваши заказы.');
    }
});

// Удаление заявки пользователем разрешено только для новых заказов.
app.post('/profile/orders/:id/delete', async (req, res) => {
    if (!req.session.user) return res.redirect('/auth');
    try {
        await db.none(
            `DELETE FROM appointments
             WHERE id = $1 AND user_id = $2 AND status = 'new'`,
            [Number(req.params.id), req.session.user.id]
        );
        res.redirect('/profile');
    } catch (error) {
        console.error('Ошибка удаления заказа:', error);
        res.status(500).send('Не удалось удалить заказ.');
    }
});

// Маршрут выхода из системы (Logout)
app.get('/logout', (req, res) => {
    req.session.destroy(() => {
        res.redirect('/');
    });
});

// POST Маршрут регистрации
app.post('/register', async (req, res) => {
    const { name, surname, patronymic, login, email, password } = req.body;

    try {
        // В базе хранится только криптографический хэш, а не исходный пароль.
        const passwordHash = await hashPassword(password);

        // Поле role не передаем в VALUES — PostgreSQL сам поставит 'user' по умолчанию
        await db.none(
            `INSERT INTO users(name, surname, patronymic, login, email, password) 
             VALUES($1, $2, $3, $4, $5, $6)`,
            [name, surname, patronymic || null, login, email, passwordHash]
        );

        res.status(200).json({ message: 'Пользователь успешно зарегистрирован!' });
    } catch (error) {
        console.error('Ошибка сохранения в БД:', error);
        
        if (error.code === '23505') {
            return res.status(400).json({ error: 'Пользователь с таким логином или email уже существует.' });
        }

        res.status(500).json({ error: 'Ошибка сервера при регистрации.' });
    }
});

// POST Маршрут авторизации
app.post('/auth', async (req, res) => {
    const { login, password } = req.body;

    try {
        // Поиск пользователя в БД по логину (pg-promise: db.oneOrNone)
        const user = await db.oneOrNone('SELECT * FROM users WHERE login = $1', [login]);

        if (!user) {
            return res.status(400).json({ error: 'Пользователь с таким логином не найден.' });
        }

        const passwordCheck = await verifyPassword(password, user.password);
        if (!passwordCheck.valid) {
            return res.status(400).json({ error: 'Неверный пароль.' });
        }

        // При успешном входе обновляем старый открытый пароль до хэша.
        if (passwordCheck.needsRehash) {
            const upgradedHash = await hashPassword(password);
            await db.none('UPDATE users SET password = $1 WHERE id = $2', [upgradedHash, user.id]);
        }

        // Записываем данные пользователя в сессию (express-session)
        req.session.user = {
            id: user.id,
            name: user.name,
            login: user.login,
            role: user.role
        };

        res.status(200).json({ 
            message: 'Успешный вход!', 
            user: req.session.user 
        });

    } catch (error) {
        console.error('Ошибка авторизации:', error);
        res.status(500).json({ error: 'Ошибка сервера при авторизации.' });
    }
});


// Административные маршруты. Доступ только аккаунтам с role = admin.
function requireAdmin(req, res, next) {
    if (!req.session.user) return res.redirect('/auth');
    if (req.session.user.role !== 'admin') return res.status(403).send('Доступ запрещён.');
    next();
}

app.get('/admin', requireAdmin, async (req, res) => {
    const status = ['new', 'confirmed', 'cancelled'].includes(req.query.status) ? req.query.status : 'new';
    try {
        const orders = await db.any(`
            SELECT a.order_id, MIN(a.order_created_at) AS created_at,
                   u.name, u.surname, u.patronymic,
                   COUNT(a.id)::int AS item_count,
                   CASE WHEN bool_or(a.status = 'cancelled') THEN 'cancelled'
                        WHEN bool_and(a.status = 'confirmed') THEN 'confirmed' ELSE 'new' END AS status,
                   string_agg(s.name, ', ' ORDER BY a.start_at) AS items,
                   string_agg(DISTINCT NULLIF(a.rejection_reason, ''), '; ') AS rejection_reason
            FROM appointments a
            JOIN users u ON u.id = a.user_id
            JOIN services s ON s.id = a.service_id
            GROUP BY a.order_id, u.name, u.surname, u.patronymic
            HAVING CASE WHEN bool_or(a.status = 'cancelled') THEN 'cancelled'
                       WHEN bool_and(a.status = 'confirmed') THEN 'confirmed' ELSE 'new' END = $1
            ORDER BY MIN(a.order_created_at) DESC`, [status]);
        res.render('admin-orders', { title: 'Управление заказами', orders, status });
    } catch (e) {
        console.error('Admin orders error:', e);
        res.status(500).send('Ошибка загрузки заказов. Убедитесь, что миграция admin_features.sql выполнена.');
    }
});

app.post('/admin/orders/:orderId/confirm', requireAdmin, async (req, res) => {
    try {
        await db.none(`UPDATE appointments SET status = 'confirmed', rejection_reason = NULL
                       WHERE order_id = $1 AND status = 'new'`, [req.params.orderId]);
        res.redirect('/admin?status=confirmed');
    } catch (e) { console.error(e); res.status(500).send('Не удалось подтвердить заказ.'); }
});

app.post('/admin/orders/:orderId/cancel', requireAdmin, async (req, res) => {
    const reason = (req.body.reason || '').trim();
    if (!reason) return res.status(400).send('Для отмены заказа необходимо указать причину.');
    try {
        await db.none(`UPDATE appointments SET status = 'cancelled', rejection_reason = $2
                       WHERE order_id = $1 AND status IN ('new', 'confirmed')`, [req.params.orderId, reason]);
        res.redirect('/admin?status=cancelled');
    } catch (e) { console.error(e); res.status(500).send('Не удалось отменить заказ.'); }
});

app.get('/admin/products', requireAdmin, async (req, res) => {
    try {
        const [products, categories] = await Promise.all([
            db.any(`SELECT s.*, c.name AS category_name FROM services s JOIN categories c ON c.id=s.category_id ORDER BY s.name`),
            db.any('SELECT id, name FROM categories ORDER BY name')
        ]);
        res.render('admin-products', { title: 'Управление товарами/услугами', products, categories, editProduct: null });
    } catch (e) { console.error(e); res.status(500).send('Не удалось загрузить товары.'); }
});

app.get('/admin/products/:id/edit', requireAdmin, async (req, res) => {
    try {
        const [products, categories, editProduct] = await Promise.all([
            db.any(`SELECT s.*, c.name AS category_name FROM services s JOIN categories c ON c.id=s.category_id ORDER BY s.name`),
            db.any('SELECT id, name FROM categories ORDER BY name'),
            db.oneOrNone('SELECT * FROM services WHERE id=$1', [Number(req.params.id)])
        ]);
        if (!editProduct) return res.status(404).send('Товар/услуга не найдены.');
        res.render('admin-products', { title: 'Редактирование', products, categories, editProduct });
    } catch (e) { console.error(e); res.status(500).send('Не удалось открыть редактирование.'); }
});

app.post('/admin/products/save', requireAdmin, async (req, res) => {
    const { id, name, description, price, image, category_id, duration_minutes } = req.body;
    if (!name?.trim() || !description?.trim() || !Number.isFinite(Number(price)) || Number(price) < 0 || !category_id || !Number.isFinite(Number(duration_minutes)) || Number(duration_minutes) <= 0) {
        return res.status(400).send('Проверьте поля: название, описание, цена, категория и длительность должны быть заполнены корректно.');
    }
    try {
        if (id) await db.none(`UPDATE services SET name=$1, description=$2, price=$3, image=$4, category_id=$5, duration_minutes=$6 WHERE id=$7`, [name.trim(), description.trim(), Number(price), image || null, Number(category_id), Number(duration_minutes), Number(id)]);
        else await db.none(`INSERT INTO services(name, description, price, image, category_id, duration_minutes) VALUES($1,$2,$3,$4,$5,$6)`, [name.trim(), description.trim(), Number(price), image || null, Number(category_id), Number(duration_minutes)]);
        res.redirect('/admin/products');
    } catch (e) { console.error(e); res.status(500).send('Не удалось сохранить позицию.'); }
});

app.post('/admin/products/:id/delete', requireAdmin, async (req, res) => {
    try {
        const used = await db.oneOrNone('SELECT id FROM appointments WHERE service_id=$1 LIMIT 1', [Number(req.params.id)]);
        if (used) return res.status(409).send('Нельзя удалить позицию, по которой уже есть записи. Вместо этого отредактируйте её.');
        await db.none('DELETE FROM services WHERE id=$1', [Number(req.params.id)]);
        res.redirect('/admin/products');
    } catch (e) { console.error(e); res.status(500).send('Не удалось удалить позицию.'); }
});

app.post('/admin/categories/add', requireAdmin, async (req, res) => {
    const name = (req.body.name || '').trim();
    if (!name) return res.status(400).send('Название категории обязательно.');
    try { await db.none('INSERT INTO categories(name) VALUES($1)', [name]); res.redirect('/admin/products'); }
    catch (e) { if (e.code === '23505') return res.status(400).send('Такая категория уже существует.'); console.error(e); res.status(500).send('Не удалось добавить категорию.'); }
});

app.post('/admin/categories/:id/delete', requireAdmin, async (req, res) => {
    try {
        const inUse = await db.oneOrNone('SELECT id FROM services WHERE category_id=$1 LIMIT 1', [Number(req.params.id)]);
        if (inUse) return res.status(409).send('Категория содержит позиции. Сначала перенесите или удалите их.');
        await db.none('DELETE FROM categories WHERE id=$1', [Number(req.params.id)]);
        res.redirect('/admin/products');
    } catch (e) { console.error(e); res.status(500).send('Не удалось удалить категорию.'); }
});

app.listen(PORT, () => {
    console.log(`Сервер запущен на http://localhost:${PORT}`);
});