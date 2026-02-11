const send = require('./send'); // Adjust the path as necessary

// Assuming you have the steps defined in your flow;
// Example function that handles the booking flow steps
function handleBookingFlow(step, res) {
    switch (step) {
        case 'ASK_EMPLOYEE':
            send(res, 'ASK_EMPLOYEE', {...});
            break;
        case 'ASK_SERVICE':
            send(res, 'ASK_SERVICE', {...});
            break;
        case 'ASK_DATE':
            send(res, 'ASK_DATE', {...});
            break;
        case 'ASK_TIME':
            send(res, 'ASK_TIME', {...});
            break;
        case 'ASK_NAME':
            send(res, 'ASK_NAME', {...});
            break;
        case 'ASK_PHONE':
            send(res, 'ASK_PHONE', {...});
            break;
        case 'ASK_EMAIL':
            send(res, 'ASK_EMAIL', {...});
            break;
        case 'SINGLE_SLOT_CONFIRM':
            send(res, 'SINGLE_SLOT_CONFIRM', {...});
            break;
        case 'CONFIRM_TODAY_OR_NEXT_WEEK':
            send(res, 'CONFIRM_TODAY_OR_NEXT_WEEK', {...});
            break;
        default:
            res.send('Unknown step');
            break;
    }
}