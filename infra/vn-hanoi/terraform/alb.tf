# ALB is the only load balancer type in Hanoi (no NLB). Local Zone ALBs do not support WAF, mTLS or Lambda targets.
# Blue and green are two target groups behind one listener with weighted forwarding (RT-1360 pattern): the deploy script
# moves the weights; terraform only creates the structure and ignores weight drift.
resource "aws_lb" "main" {
  count              = var.enable_alb ? 1 : 0
  name               = "${var.name}-${var.env}"
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = [aws_subnet.edge.id]
}

resource "aws_lb_target_group" "slot" {
  for_each    = var.enable_alb ? toset(["blue", "green"]) : toset([])
  name        = "${var.name}-${var.env}-${each.key}"
  port        = var.container_port
  protocol    = "HTTP"
  vpc_id      = aws_vpc.main.id
  target_type = "instance"

  health_check {
    path                = var.health_path
    healthy_threshold   = 2
    unhealthy_threshold = 3
    interval            = 10
    timeout             = 5
    matcher             = "200"
  }
  deregistration_delay = 15
}

resource "aws_lb_listener" "https" {
  count             = var.enable_alb && var.certificate_arn != "" ? 1 : 0
  load_balancer_arn = aws_lb.main[0].arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn

  default_action {
    type = "forward"
    forward {
      target_group {
        arn    = aws_lb_target_group.slot["blue"].arn
        weight = 100
      }
      target_group {
        arn    = aws_lb_target_group.slot["green"].arn
        weight = 0
      }
    }
  }

  lifecycle { ignore_changes = [default_action] }
}

resource "aws_lb_listener" "http_redirect" {
  count             = var.enable_alb ? 1 : 0
  load_balancer_arn = aws_lb.main[0].arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}
