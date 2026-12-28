export async function getInventory(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const inventory = { available: 0, pending: 0, sold: 0 };
    for (const pet of await store.list('pets')) {
      if (typeof pet.status === 'string') {
        inventory[pet.status] = (inventory[pet.status] ?? 0) + 1;
      }
    }
    respond.send(req, res, 200, inventory);
  } catch (error) {
    next(error);
  }
}

export async function placeOrder(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const body = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body) || Buffer.isBuffer(body)) {
      respond.sendError(req, res, 400, { message: 'Invalid input' });
      return;
    }

    const order = { ...body };
    if (order.petId !== undefined && !(await store.has('pets', String(order.petId)))) {
      respond.sendError(req, res, 400, { message: 'Invalid petId' });
      return;
    }
    if (order.id === undefined) {
      order.id = await store.nextId('orders');
    } else if (await store.has('orders', String(order.id))) {
      respond.sendError(req, res, 400, { message: `Order ${order.id} already exists` });
      return;
    }
    if (order.status === undefined) {
      order.status = 'placed';
    }
    if (order.complete === undefined) {
      order.complete = false;
    }

    await store.put('orders', String(order.id), order);
    respond.send(req, res, 200, order, 'Order');
  } catch (error) {
    next(error);
  }
}

export async function getOrderById(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const order = await store.get('orders', String(req.params.orderId));
    if (!order) {
      respond.sendError(req, res, 404, { message: 'Order not found' });
      return;
    }
    respond.send(req, res, 200, order, 'Order');
  } catch (error) {
    next(error);
  }
}

export async function deleteOrder(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const deleted = await store.delete('orders', String(req.params.orderId));
    if (!deleted) {
      respond.sendError(req, res, 404, { message: 'Order not found' });
      return;
    }
    res.status(200).end();
  } catch (error) {
    next(error);
  }
}
