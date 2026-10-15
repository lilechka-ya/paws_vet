const express = require('express');
const path = require('path');
const app = express();
const PORT = 3000;

app.set('view engine', 'ejs');
app.use(express.static('public'));

app.use('/css', express.static(path.join(__dirname, 'node_modules/bootstrap/dist/css')));
app.use('/js', express.static(path.join(__dirname, 'node_modules/bootstrap/dist/js')));

app.get('/', (req, res) => {
    res.render('index', { title: 'Главная' });
});

app.get('/catalog', (req, res) => {
    res.render('catalog', { title: 'Каталог услуг' });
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

app.listen(PORT, () => {
  console.log(`Сервер запущен на http://localhost:${PORT}`);
});