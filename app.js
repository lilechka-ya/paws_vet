const express = require('express');
const path = require('path');
const db = require('./db');
const session = require('express-session');
const crypto = require('crypto');
const { promisify } = require('util');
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

app.get('/contacts', (req, res) => {
    res.render('contacts', { title: 'Контакты' });
});

app.get('/register', (req, res) => {
    res.render('register', { title: 'Регистрация' });
});

app.get('/auth', (req, res) => {
    res.render('auth', { title: 'Авторизация' });
});

// Маршрут личного кабинета
app.get('/profile', (req, res) => {
    if (!req.session.user) {
        return res.redirect('/auth'); // Перенаправляем неавторизованного пользователя
    }
    res.render('profile', { title: 'Личный кабинет' });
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

app.listen(PORT, () => {
    console.log(`Сервер запущен на http://localhost:${PORT}`);
});