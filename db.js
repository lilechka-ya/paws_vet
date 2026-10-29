const pgp = require('pg-promise')();

//настройки подключения
const db = pgp({
    host: 'localhost',
    port: 5432,
    database: 'paws',
    user: 'postgres',
    password: '100624'
});

module.exports = db;